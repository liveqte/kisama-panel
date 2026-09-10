// src/lib/ai/llm.ts
// AI 助手的脑：OpenAI 兼容 /chat/completions 客户端
// - 双协议：原生函数调用（tools 工具循环）/ 兼容模式（JSON 计划，COMPAT——仅保运行不迭代）
// - 跨域策略：direct 直连 / auto 直连网络失败自动走中转池重试一次 / relay 强制中转
// - 🔒 隐私兜底防线：发送前对整个请求体做出站脱敏 —— 用本地实际存在的密钥串做精确替换
//   （原串就在 localStorage，精确匹配比模式匹配可靠），再叠 PEM/64位Hex 模式替换

import { loadAiConfig } from './types';
import { readProxyConfig } from '../proxy-health';
import type { AiToolSchema } from './tools';

export interface AiToolCall {
  id: string;
  name: string;
  args: string; // JSON 字符串，由调用方解析
}

export interface AiChatResponse {
  content: string | null;
  toolCalls: AiToolCall[];
  /** 是否显式到达对话终点（finish_reason === 'stop'，模型不再要调用工具） */
  finished: boolean;
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** assistant 消息的工具调用声明（函数调用协议回传用） */
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  /** tool 消息关联的工具调用 id */
  tool_call_id?: string;
}

// ==================== 出站脱敏 ====================

/** 遍历 JSON 结构，收集敏感键名下的长字符串值 */
function collectFromObject(obj: any, out: Set<string>) {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (/(pass|token|secret|priv|key)/i.test(k) && v.length >= 12) out.add(v);
    } else if (v && typeof v === 'object') {
      collectFromObject(v, out);
    }
  }
}

/** 从 localStorage 收集本机全部密钥串（全局/节点私钥、WebDAV 密码、状态页 Token、AI Key） */
function collectSecrets(): string[] {
  const out = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      if (/(pass|token|secret|priv|key)/i.test(key) && raw.length >= 12 && !raw.startsWith('{') && !raw.startsWith('[')) {
        out.add(raw);
        continue;
      }
      if (raw.startsWith('{') || raw.startsWith('[')) {
        try { collectFromObject(JSON.parse(raw), out); } catch { /* 非 JSON 忽略 */ }
      }
    }
  } catch { /* localStorage 不可用时跳过精确替换，仍有模式兜底 */ }
  return [...out];
}

/** 出站请求体脱敏：精确替换本地密钥 + PEM / 64位Hex 模式替换 */
export function sanitizeOutbound(text: string): string {
  let result = text;
  for (const secret of collectSecrets()) {
    if (secret.length >= 12) result = result.split(secret).join('[REDACTED]');
  }
  result = result.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED-PEM]');
  result = result.replace(/\b[0-9a-fA-F]{64}\b/g, '[REDACTED-HEX]');
  return result;
}

// ==================== 工具支持探测（函数调用 vs 兼容模式） ====================

const TOOLS_SUPPORT_KEY = 'kisama_ai_tools_support';

/**
 * 探测当前模型是否支持原生 tools 参数：
 * 发一个最小 tools 请求，接口正常返回 JSON 即视为支持。结果按 model 名缓存，
 * 配置变更（baseURL/model）后自动重新探测。探测失败/明确报错 → false（兼容模式）。
 */
export function probeToolsSupport(cfg: { baseURL: string; model: string; apiKey?: string; requestMode?: string }, signal?: AbortSignal): Promise<boolean> {
  return (async () => {
    const fullCfg = {
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey || '',
      requestMode: (cfg.requestMode === 'direct' || cfg.requestMode === 'relay' || cfg.requestMode === 'auto') ? cfg.requestMode : 'auto',
    } as { baseURL: string; apiKey: string; requestMode: AiRequestMode };
    try {
      const raw = localStorage.getItem(TOOLS_SUPPORT_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached?.baseURL === cfg.baseURL && cached?.model === cfg.model && typeof cached?.supported === 'boolean') {
          return cached.supported;
        }
      }
      const res = await Promise.race([
          postChat(
            {
              model: cfg.model,
              messages: [{ role: 'user', content: '你好' }],
              max_tokens: 16,
              tools: [{ type: 'function', function: { name: 'ping', description: '连通性测试', parameters: { type: 'object', properties: {} } } }],
            },
            fullCfg,
            signal
          ),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('探测超时(20s)')), 20_000)),
      ]);
      const supported = typeof res?.choices?.[0]?.message !== 'undefined';
      try {
        localStorage.setItem(TOOLS_SUPPORT_KEY, JSON.stringify({ baseURL: cfg.baseURL, model: cfg.model, supported, ts: Date.now() }));
      } catch { /* 缓存失败不影响探测结果 */ }
      return supported;
    } catch (e: any) {
      // 接口明确拒绝 tools（HTTP 业务错误）→ 缓存"不支持"；网络类故障 → 不缓存，下次再探
      const isHttpVerdict = e instanceof Error && /AI 接口返回 HTTP/.test(e.message);
      if (isHttpVerdict) {
        try {
          localStorage.setItem(TOOLS_SUPPORT_KEY, JSON.stringify({ baseURL: cfg.baseURL, model: cfg.model, supported: false, ts: Date.now() }));
        } catch { /* 忽略 */ }
      }
      return false;
    }
  })();
}

/** 清除工具支持缓存（配置变更/显式重试时调用） */
export function clearToolsSupportCache() {
  try { localStorage.removeItem(TOOLS_SUPPORT_KEY); } catch { /* 忽略 */ }
}

// ==================== 请求链路 ====================

function joinBase(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, '');
}

function pickRelayBase(): string | null {
  const cfg = readProxyConfig();
  if (!cfg?.enabled || !Array.isArray(cfg.domains) || cfg.domains.length === 0) return null;
  const pool = cfg.healthyDomains?.length ? cfg.healthyDomains : cfg.domains;
  return pool[0] || null;
}

function networkErrorHint(err: any, hasRelay: boolean): Error {
  const isNetworkErr = err instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed/i.test(String(err?.message || ''));
  if (!isNetworkErr) return err instanceof Error ? err : new Error(String(err));
  const via = hasRelay
    ? '自动中转重试也失败了'
    : '且当前未配置中转站点池';
  return new Error(
    `AI 接口请求失败（疑似浏览器跨域/网络拦截，${via}）。` +
    (hasRelay ? '' : '解决办法：在 设置→通用配置 的中转站点池中添加一个中转站，或更换支持浏览器跨域(CORS)的 API 地址（DeepSeek/Kimi/GLM/OpenAI 官方接口均可直连）。')
  );
}

async function postChat(
  body: Record<string, any>,
  cfg: { baseURL: string; apiKey: string; requestMode: AiRequestMode },
  signal?: AbortSignal
): Promise<any> {
  const url = `${joinBase(cfg.baseURL)}/chat/completions`;
  const payload = sanitizeOutbound(JSON.stringify(body));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;

  const postOnce = async (target: string): Promise<any> => {
    const res = await fetch(target, { method: 'POST', headers, body: payload, signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`AI 接口返回 HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    let json: any;
    try { json = JSON.parse(text); } catch {
      throw new Error(`AI 接口响应不是 JSON: ${text.slice(0, 150)}`);
    }
    if (!json?.choices?.[0]?.message) {
      throw new Error(`AI 接口响应格式异常: ${text.slice(0, 150)}`);
    }
    return json;
  };

  if (cfg.requestMode === 'direct') return postOnce(url);

  const relay = pickRelayBase();
  if (cfg.requestMode === 'relay') {
    if (!relay) throw new Error('请求模式为"强制中转"，但中转站点池未配置或未启用（设置→通用设置）');
    return postOnce(`${relay}/kisamaproxy/${url}`);
  }

  // auto：先直连；网络层失败（CORS 典型症状）且有中转 → 走中转重试一次
  try {
    return await postOnce(url);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    if (e instanceof Error && /AI 接口返回 HTTP/.test(e.message)) throw e; // 业务错误无需中转
    const hasRelay = !!relay;
    if (!hasRelay) throw networkErrorHint(e, false);
    try {
      return await postOnce(`${relay}/kisamaproxy/${url}`);
    } catch (e2: any) {
      if (signal?.aborted) throw e2;
      throw networkErrorHint(e2, true);
    }
  }
}

type AiRequestMode = 'direct' | 'auto' | 'relay';

/** 发起一次对话补全（支持 tools），返回 content + tool_calls。 */
export async function chat(
  messages: AiChatMessage[],
  signal?: AbortSignal,
  opts?: { tools?: AiToolSchema[]; maxTokens?: number }
): Promise<AiChatResponse> {
  const cfg = loadAiConfig();
  if (!cfg) {
    throw new Error('尚未配置 AI 接口：点击助手面板右上角 ⚙️ 填写接口地址、API Key 与模型名');
  }
  const body: Record<string, any> = {
    model: cfg.model,
    messages: messages.map(m => ({ role: m.role, content: m.content, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) })),
    temperature: 0.2,
    max_tokens: opts?.maxTokens ?? 6000,
    stream: false,
  };
  if (opts?.tools?.length) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  const json = await postChat(body, cfg, signal);
  const msg = json?.choices?.[0]?.message;
  const tcs: AiToolCall[] = Array.isArray(msg?.tool_calls)
    ? msg.tool_calls.map((tc: any) => ({
        id: String(tc?.id || `call_${Math.random().toString(36).slice(2)}`),
        name: String(tc?.function?.name || ''),
        args: String(tc?.function?.arguments || '{}'),
      }))
    : [];
  return {
    content: typeof msg?.content === 'string' ? msg.content : null,
    toolCalls: tcs,
    finished: json?.choices?.[0]?.finish_reason === 'stop' && tcs.length === 0,
  };
}

// ==================== 计划解析（COMPAT 兼容模式：不支持 tools 的模型走 JSON 计划协议） ====================

/** 容错解析模型返回的动作计划（剥围栏 → 直接 parse → 首尾大括号截取） */
export function extractPlan(content: string): { say: string; plan: any[]; needVerify: boolean } {
  let text = content.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s === -1 || e <= s) throw new Error(`AI 未返回可解析的 JSON 计划：${content.slice(0, 150)}`);
    try {
      parsed = JSON.parse(text.slice(s, e + 1));
    } catch {
      throw new Error(`AI 返回的 JSON 解析失败：${content.slice(0, 150)}`);
    }
  }
  const plan = {
    say: typeof parsed?.say === 'string' ? parsed.say : '',
    plan: Array.isArray(parsed?.plan)
      ? parsed.plan.filter((a: any) => a && typeof a === 'object' && typeof a.type === 'string').slice(0, 20)
      : [],
    needVerify: !!parsed?.needVerify,
  };
  if (!plan.say && plan.plan.length === 0) {
    throw new Error(`AI 返回了空计划：${content.slice(0, 150)}`);
  }
  return plan;
}
