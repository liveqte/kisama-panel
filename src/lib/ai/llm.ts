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
// 💡 TTL 缓存：AI 工具循环每轮请求都调 sanitizeOutbound，原先每轮全量 JSON.parse
//    整个 localStorage（含大会话历史）；密钥集短时间内不变，10s 内直接复用
let _secretsCache: { at: number; secrets: string[] } | null = null;
const SECRETS_CACHE_TTL_MS = 10_000;

function collectSecrets(): string[] {
  if (_secretsCache && Date.now() - _secretsCache.at < SECRETS_CACHE_TTL_MS) {
    return _secretsCache.secrets;
  }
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
  const secrets = [...out];
  _secretsCache = { at: Date.now(), secrets };
  return secrets;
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

/** 读取当前 baseURL/model 的探测缓存；未探测/缓存损坏/配置不匹配均返回 null */
export function readCachedToolsSupport(baseURL: string, model: string): boolean | null {
  try {
    const raw = localStorage.getItem(TOOLS_SUPPORT_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (cached?.baseURL === baseURL && cached?.model === model && typeof cached?.supported === 'boolean') {
      return cached.supported;
    }
  } catch { /* 缓存损坏按未检测处理 */ }
  return null;
}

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
      const cached = readCachedToolsSupport(cfg.baseURL, cfg.model);
      if (cached !== null) return cached;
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

/** OpenAI 兼容响应 → 统一 AiChatResponse（chat 与流式降级路径共用） */
function mapChatResponse(json: any): AiChatResponse {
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
  return mapChatResponse(await postChat(body, cfg, signal));
}

// ==================== 流式输出（SSE 逐字） ====================

export interface ChatStreamOptions {
  tools?: AiToolSchema[];
  maxTokens?: number;
  /** 每收到内容增量时回调，参数为累计全文（UI 直接整体替换渲染） */
  onDelta?: (fullText: string) => void;
}

/**
 * 内存级降级标记：接口/中转对 stream:true 给出非 SSE 响应（网关整体缓冲）时置位，
 * 本页面会话内不再反复尝试流式（直接走 chat 非流式）。网络类瞬时故障不置位。
 */
let streamUnavailable = false;

/**
 * SSE 行缓冲解析器：字节流解码后的文本块 → 按 data: 行回调。
 * 独立纯函数便于边界测试（CRLF / 裸 CR / 跨块断行 / 无换行结尾）。
 */
export function createSseLineParser(onData: (data: string) => void): { push(chunk: string): void; flush(): void } {
  let buf = '';
  const processLine = (line: string) => {
    const t = line.trim();
    if (!t || t.startsWith(':')) return; // 空行（事件分隔）/ 心跳注释行
    if (t.startsWith('data:')) onData(t.slice(5).trimStart());
  };
  return {
    push(chunk: string) {
      buf += chunk;
      const parts = buf.split(/\r\n|\r|\n/);
      buf = parts.pop() ?? ''; // 末段可能是断行，留缓冲
      for (const line of parts) processLine(line);
    },
    flush() {
      if (buf) { processLine(buf); buf = ''; }
    },
  };
}

/** 工具调用增量组装：流式协议按 index 分片传 id/name/arguments，需拼回完整调用 */
function assembleStreamToolCalls(acc: Map<number, { id: string; name: string; args: string }>): AiToolCall[] {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, a]) => ({
      id: a.id || `call_${Math.random().toString(36).slice(2)}`,
      name: a.name,
      args: a.args || '{}',
    }));
}

/** 消费 SSE 响应体：增量回调 onDelta，结束后返回与 chat() 相同结构的 AiChatResponse */
async function consumeSseStream(res: Response, onDelta: (full: string) => void): Promise<AiChatResponse> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('AI 流式响应不可读（response.body 为空）');
  const decoder = new TextDecoder('utf-8');
  let content = '';
  let finishReason: string | null = null;
  let doneSent = false;
  let interrupted: string | null = null;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();

  const handleData = (data: string) => {
    if (data === '[DONE]') { doneSent = true; return; }
    let json: any;
    try { json = JSON.parse(data); } catch { return; } // 个别网关注入的非 JSON 心跳行
    const choice = json?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content.length) {
      content += delta.content;
      onDelta(content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const d of delta.tool_calls) {
        const idx = typeof d?.index === 'number' ? d.index : toolAcc.size;
        let acc = toolAcc.get(idx);
        if (!acc) { acc = { id: '', name: '', args: '' }; toolAcc.set(idx, acc); }
        if (d.id) acc.id = String(d.id);
        if (typeof d.function?.name === 'string') acc.name += d.function.name;
        if (typeof d.function?.arguments === 'string') acc.args += d.function.arguments;
      }
    }
    if (choice.finish_reason) finishReason = String(choice.finish_reason);
  };

  const parser = createSseLineParser(handleData);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode()); // flush 多字节残尾
    parser.flush();
  } catch (e: any) {
    try { reader.cancel(); } catch { /* 已断开 */ }
    if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) throw e;
    interrupted = e?.message || String(e);
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }

  const toolCalls = assembleStreamToolCalls(toolAcc);
  // 断流且什么都没收到 → 报错走降级；已收到部分内容 → 尽力返回（部分服务商不发 [DONE] 直接关流，等同正常结束）
  if (!doneSent && !finishReason && !content && toolCalls.length === 0) {
    throw new Error(`AI 流式响应中断${interrupted ? `：${interrupted}` : '（连接提前关闭）'}`);
  }
  if (interrupted) console.warn('[ai] SSE 中断，返回已接收部分内容:', interrupted);
  return {
    content: content || null,
    toolCalls,
    finished: finishReason === 'stop' && toolCalls.length === 0,
  };
}

/** 流式请求链路：与 postChat 相同的 direct / auto / relay 语义，逐块回调 onDelta */
async function postStream(
  body: Record<string, any>,
  cfg: { baseURL: string; apiKey: string; requestMode: AiRequestMode },
  signal: AbortSignal | undefined,
  onDelta: (full: string) => void
): Promise<AiChatResponse> {
  const url = `${joinBase(cfg.baseURL)}/chat/completions`;
  const payload = sanitizeOutbound(JSON.stringify(body));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;

  const streamOnce = async (target: string): Promise<AiChatResponse> => {
    const res = await fetch(target, { method: 'POST', headers, body: payload, signal });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`AI 接口返回 HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const ctype = String(res.headers.get('content-type') || '');
    if (!/text\/event-stream/i.test(ctype)) {
      // 200 但不是 SSE：网关/中转整体缓冲了响应 → 按普通 JSON 解析（本次成功，仅标记后续不再流式）
      streamUnavailable = true;
      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch {
        throw new Error(`AI 接口响应不是 JSON: ${text.slice(0, 150)}`);
      }
      if (!json?.choices?.[0]?.message) {
        throw new Error(`AI 接口响应格式异常: ${text.slice(0, 150)}`);
      }
      const resp = mapChatResponse(json);
      if (resp.content) onDelta(resp.content);
      return resp;
    }
    return consumeSseStream(res, onDelta);
  };

  if (cfg.requestMode === 'direct') return streamOnce(url);

  const relay = pickRelayBase();
  if (cfg.requestMode === 'relay') {
    if (!relay) throw new Error('请求模式为"强制中转"，但中转站点池未配置或未启用（设置→通用设置）');
    return streamOnce(`${relay}/kisamaproxy/${url}`);
  }

  // auto：先直连；网络层失败（CORS 典型症状）且有中转 → 走中转重试一次（语义同 postChat）
  try {
    return await streamOnce(url);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    if (e instanceof Error && /AI 接口返回 HTTP/.test(e.message)) throw e; // 业务错误无需中转
    if (!relay) throw networkErrorHint(e, false);
    try {
      return await streamOnce(`${relay}/kisamaproxy/${url}`);
    } catch (e2: any) {
      if (signal?.aborted) throw e2;
      throw networkErrorHint(e2, true);
    }
  }
}

/** 发起一次流式对话补全（支持 tools），逐字回调，返回值与 chat() 同构。失败自动降级非流式。 */
export async function chatStream(
  messages: AiChatMessage[],
  signal?: AbortSignal,
  opts?: ChatStreamOptions
): Promise<AiChatResponse> {
  const cfg = loadAiConfig();
  if (!cfg) {
    throw new Error('尚未配置 AI 接口：点击助手面板右上角 ⚙️ 填写接口地址、API Key 与模型名');
  }
  // 已知不支持流式 / 无增量回调需求 → 直接走非流式老路
  if (streamUnavailable || !opts?.onDelta) {
    return chat(messages, signal, opts);
  }
  const body: Record<string, any> = {
    model: cfg.model,
    messages: messages.map(m => ({ role: m.role, content: m.content, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) })),
    temperature: 0.2,
    max_tokens: opts?.maxTokens ?? 6000,
    stream: true,
  };
  if (opts?.tools?.length) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  try {
    return await postStream(body, cfg, signal, opts.onDelta);
  } catch (e: any) {
    if (signal?.aborted || e?.name === 'AbortError') throw e;
    // 流式失败且未产出内容 → 降级非流式重试一次（最坏情况 = 原一次性体验）
    const resp = await chat(messages, signal, { tools: opts.tools, maxTokens: opts.maxTokens });
    // HTTP/协议类失败说明该接口/网关不适配流式 → 本会话不再尝试；纯网络抖动不标记
    if (e instanceof Error && /AI 接口返回 HTTP|响应不是 JSON|响应格式异常|流式响应/.test(e.message)) {
      streamUnavailable = true;
    }
    if (resp.content) opts.onDelta(resp.content);
    return resp;
  }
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
