// src/lib/ai/llm.ts
// AI 助手的脑：OpenAI 兼容接口客户端
// - 两种接口协议：chat=/chat/completions（默认，兼容旧配置）/ responses=/responses（OpenAI Responses API）
// - 双协议：原生函数调用（tools 工具循环）/ 兼容模式（JSON 计划，COMPAT——仅保运行不迭代）
// - 跨域策略：direct 直连 / auto 直连网络失败自动走中转池重试一次 / relay 强制中转
// - 🔒 隐私兜底防线：发送前对整个请求体做出站脱敏 —— 用本地实际存在的密钥串做精确替换
//   （原串就在 localStorage，精确匹配比模式匹配可靠），再叠 PEM/64位Hex 模式替换

import { loadAiConfig, normalizeProtocol, type AiProtocol, type AiRequestMode } from './types';
import { readProxyConfig } from '../proxy-health';
import type { AiToolSchema } from './tools';

export interface AiToolCall {
  id: string;
  name: string;
  args: string; // JSON 字符串，由调用方解析
}

export interface AiChatResponse {
  content: string | null;
  /** 模型思考链（Chat: reasoning_content/reasoning；Responses: reasoning summary/content） */
  reasoning: string | null;
  toolCalls: AiToolCall[];
  /** 是否显式到达对话终点（finish_reason === 'stop'，模型不再要调用工具） */
  finished: boolean;
  /** 流式连接中途断开且已自动续写仍失败：返回已接收的部分内容（可能不完整） */
  interrupted?: boolean;
  /** 流式内容经过断线自动续写拼接完成（文本完整，多段拼合） */
  continued?: boolean;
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

const SECRET_KEY_RE = /(pass|token|secret|priv|key)/i;

/** 遍历 JSON 结构，收集敏感键名下的长字符串值 */
function collectFromObject(obj: any, out: Set<string>) {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (SECRET_KEY_RE.test(k) && v.length >= 12) out.add(v);
    } else if (v && typeof v === 'object') {
      collectFromObject(v, out);
    }
  }
}

/** 解析单条 localStorage 记录里的敏感串 */
function extractSecretsFromRaw(key: string, raw: string): string[] {
  const out = new Set<string>();
  if (SECRET_KEY_RE.test(key) && raw.length >= 12 && !raw.startsWith('{') && !raw.startsWith('[')) {
    out.add(raw);
    return [...out];
  }
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try { collectFromObject(JSON.parse(raw), out); } catch { /* 非 JSON 忽略 */ }
  }
  return [...out];
}

/**
 * 从 localStorage 收集本机全部密钥串（全局/节点私钥、WebDAV 密码、状态页 Token、AI Key）。
 * 按 key 缓存「raw → 解析结果」：每次出站都实时读取 localStorage，只有内容变化的键才重新
 * JSON.parse（无 TTL，刚保存/更换的密钥立即生效；且避开大会话历史的重复解析开销）。
 */
const _secretsByKey = new Map<string, { raw: string; secrets: string[] }>();

/** 会话级敏感串（临时密钥 / MCP token 等不落 localStorage 的凭证） */
const _sessionSecrets = new Set<string>();
const MAX_SESSION_SECRETS = 512;

/** 显式登记一条会话敏感串：登记后每次出站都会精确替换（用于临时密钥、MCP token） */
export function registerSensitiveSecret(value: string | null | undefined): void {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v.length < 8 || _sessionSecrets.has(v)) return;
  if (_sessionSecrets.size >= MAX_SESSION_SECRETS) {
    const oldest = _sessionSecrets.values().next().value;
    if (oldest) _sessionSecrets.delete(oldest);
  }
  _sessionSecrets.add(v);
}

function collectSecrets(): string[] {
  const out = new Set<string>();
  const liveKeys = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      liveKeys.add(key);
      const raw = localStorage.getItem(key);
      if (!raw) { _secretsByKey.delete(key); continue; }
      let entry = _secretsByKey.get(key);
      if (!entry || entry.raw !== raw) {
        entry = { raw, secrets: extractSecretsFromRaw(key, raw) };
        _secretsByKey.set(key, entry);
      }
      for (const s of entry.secrets) out.add(s);
    }
  } catch { /* localStorage 不可用时跳过精确替换，仍有模式兜底 */ }
  for (const key of [..._secretsByKey.keys()]) {
    if (!liveKeys.has(key)) _secretsByKey.delete(key);
  }
  for (const s of _sessionSecrets) out.add(s);
  return [...out];
}

/** 精确替换的变体：原串 + JSON 字符串转义形态（多行 PEM / 分段 hex 序列化后换行是 \n 字面量） */
function secretVariants(secret: string): string[] {
  const out = [secret];
  if (/["\\\n\r\t]/.test(secret)) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped && escaped !== secret) out.push(escaped);
  }
  return out;
}

function collectSecretVariants(): string[] {
  const out = new Set<string>();
  for (const secret of collectSecrets()) {
    if (secret.length < 8) continue;
    for (const v of secretVariants(secret)) out.add(v);
  }
  // 长串优先替换，避免短串是长串子串时留下残片
  return [...out].sort((a, b) => b.length - a.length);
}

/** 私钥/PEM/hex/凭据模式脱敏（纯文本层） */
function redactPatterns(input: string): string {
  let result = input;

  // 1) 完整 PEM 私钥块（大小写、标签前后空格、BLOCK 形态兼容）
  result = result.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gi,
    '[REDACTED-PEM]'
  );
  // 2) 截断/缺失 END 的 PEM：抹掉头及后续 base64 主体（JSON 字符串里换行为 \n 字面量）
  result = result.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:\\r|\\n)|[\sA-Za-z0-9+/=])*/gi,
    '[REDACTED-PEM]'
  );

  // 3) 64 位 hex（含 0x/0X 前缀）；单词边界按字母数字判定，避免从 base64 长串中间截取
  result = result.replace(
    /(^|[^0-9a-zA-Z])(?:0[xX])?[0-9a-fA-F]{64}(?![0-9a-zA-Z])/g,
    '$1[REDACTED-HEX]'
  );
  // 4) 被空格/换行/冒号/连字符分组的 64 位 hex（如 8-8-8-... 形式）；
  //    仅当合并后的 hex 恰好 64 位才替换，避免误伤普通短 hex 列表
  result = result.replace(
    /(^|[^0-9a-zA-Z])((?:0[xX])?[0-9a-fA-F]{2,}(?:(?:\s+|\\[nrt]+|:|-)+[0-9a-fA-F]{2,})+)(?![0-9a-zA-Z])/g,
    (match, lead: string, seq: string) => {
      const hex = seq.replace(/0[xX]/g, '').replace(/[^0-9a-fA-F]/g, '');
      return hex.length === 64 ? `${lead}[REDACTED-HEX]` : match;
    }
  );

  // 5) Bearer Token（含 MCP Authorization 头）
  result = result.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]');
  // 6) 文本内 JSON 敏感字段值（远端配置文件、日志、用户粘贴的 JSON 等）
  result = result.replace(
    /("(?:[a-z0-9_-]*(?:private[_-]?key|pri[_-]?key|secret|token|pass(?:word|wd)?|api[_-]?key|authorization)[a-z0-9_-]*)"\s*:\s*")[^"]*(")/gi,
    '$1[REDACTED]$2'
  );
  // 7) kisama:// 分享链接 / URL 查询参数里的密钥与密码
  result = result.replace(
    /([?&](?:ecdsaprikey|eciesprikey|pass|token|key|secret|api[_-]?key)=)[^&#\s"']+/gi,
    '$1[REDACTED]'
  );

  return result;
}

function sanitizeText(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (result.includes(secret)) result = result.split(secret).join('[REDACTED]');
  }
  return redactPatterns(result);
}

/** 出站请求体脱敏：精确替换本地/会话密钥 + PEM / hex / 凭据模式替换 */
export function sanitizeOutbound(text: string): string {
  return sanitizeText(text, collectSecretVariants());
}

/** 深度脱敏字符串字段后再序列化：在 JSON 转义之前处理原文，
 *  多行 PEM、分段 hex 等含换行/引号的密钥也能被原文级精确替换与模式匹配 */
function redactDeepStrings(value: any, secrets: string[]): any {
  if (typeof value === 'string') return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map(v => redactDeepStrings(v, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeepStrings(v, secrets);
    return out;
  }
  return value;
}

/** 构造最终出站 JSON 载荷：原文级深度脱敏 + 序列化后再兜底一遍 */
function sanitizeRequestBody(body: Record<string, any>): string {
  const secrets = collectSecretVariants();
  const cleaned = redactDeepStrings(body, secrets);
  return sanitizeText(JSON.stringify(cleaned), secrets);
}

// ==================== 接口协议适配（Chat Completions / Responses API） ====================

function endpointPath(protocol: AiProtocol): string {
  return protocol === 'responses' ? '/responses' : '/chat/completions';
}

/** Chat Completions 工具声明（嵌套 function）→ Responses API 扁平工具声明 */
function toResponsesTools(tools: AiToolSchema[]): any[] {
  return tools.map(t => ({
    type: 'function',
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));
}

/**
 * 内部统一消息（Chat Completions 形态）→ Responses API 的 instructions + input 项。
 * - system 消息收进 instructions；
 * - assistant.tool_calls 转成 function_call 项（call_id 关联工具结果）；
 * - role=tool 转成 function_call_output 项。
 */
function buildResponsesInput(messages: AiChatMessage[]): { instructions: string; input: any[] } {
  const sys: string[] = [];
  const input: any[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) sys.push(m.content);
    } else if (m.role === 'user') {
      input.push({ role: 'user', content: m.content ?? '' });
    } else if (m.role === 'assistant') {
      if (m.content) input.push({ role: 'assistant', content: m.content });
      if (m.tool_calls?.length) {
        for (const tc of m.tool_calls) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || '{}',
          });
        }
      }
    } else if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id || '', output: m.content ?? '' });
    }
  }
  return { instructions: sys.join('\n\n'), input };
}

/** 按协议构造请求体（chat / responses）；流式与非流式共用，仅 stream 标志不同 */
function buildRequestBody(
  protocol: AiProtocol,
  cfg: { model: string },
  messages: AiChatMessage[],
  opts: { tools?: AiToolSchema[]; maxTokens?: number } | undefined,
  stream: boolean
): Record<string, any> {
  const maxTokens = opts?.maxTokens ?? 6000;
  if (protocol === 'responses') {
    const { instructions, input } = buildResponsesInput(messages);
    const body: Record<string, any> = {
      model: cfg.model,
      input,
      max_output_tokens: maxTokens,
      stream,
    };
    if (instructions) body.instructions = instructions;
    if (opts?.tools?.length) {
      body.tools = toResponsesTools(opts.tools);
      body.tool_choice = 'auto';
    }
    return body;
  }
  const body: Record<string, any> = {
    model: cfg.model,
    messages: messages.map(m => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    })),
    temperature: 0.2,
    max_tokens: maxTokens,
    stream,
  };
  if (opts?.tools?.length) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  return body;
}

/** 按协议校验响应 JSON 结构（HTTP 200 但格式/业务失败时给出明确报错） */
function validateResponseJson(protocol: AiProtocol, json: any, text: string): void {
  if (protocol === 'responses') {
    if (json?.status === 'failed') {
      throw aiBusinessError(`AI 接口响应失败: ${json?.error?.message || json?.incomplete_details?.reason || text.slice(0, 150)}`);
    }
    if (json?.error && !Array.isArray(json?.output)) {
      const msg = typeof json.error === 'string' ? json.error : (json.error?.message || JSON.stringify(json.error).slice(0, 150));
      throw aiBusinessError(`AI 接口响应错误: ${msg}`);
    }
    if (!Array.isArray(json?.output) && typeof json?.output_text !== 'string') {
      throw aiFormatError(`AI 接口响应格式异常: ${text.slice(0, 150)}`);
    }
    return;
  }
  if (!json?.choices?.[0]?.message) {
    throw aiFormatError(`AI 接口响应格式异常: ${text.slice(0, 150)}`);
  }
}

// ==================== 工具支持探测（函数调用 vs 兼容模式） ====================

const TOOLS_SUPPORT_KEY = 'kisama_ai_tools_support';

/** 读取当前 baseURL/model/protocol 的探测缓存；未探测/缓存损坏/配置不匹配均返回 null */
export function readCachedToolsSupport(baseURL: string, model: string, protocol?: string): boolean | null {
  try {
    const raw = localStorage.getItem(TOOLS_SUPPORT_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    const cachedProtocol = normalizeProtocol(cached?.protocol);
    if (cached?.baseURL === baseURL && cached?.model === model && cachedProtocol === normalizeProtocol(protocol) && typeof cached?.supported === 'boolean') {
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
export function probeToolsSupport(cfg: { baseURL: string; model: string; apiKey?: string; requestMode?: string; protocol?: string }, signal?: AbortSignal): Promise<boolean> {
  return (async () => {
    const protocol = normalizeProtocol(cfg.protocol);
    const fullCfg = {
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey || '',
      requestMode: (cfg.requestMode === 'direct' || cfg.requestMode === 'relay' || cfg.requestMode === 'auto') ? cfg.requestMode : 'auto',
    } as { baseURL: string; apiKey: string; requestMode: AiRequestMode };
    try {
      const cached = readCachedToolsSupport(cfg.baseURL, cfg.model, protocol);
      if (cached !== null) return cached;
      const pingTool: AiToolSchema = { type: 'function', function: { name: 'ping', description: '连通性测试', parameters: { type: 'object', properties: {} } } };
      const probeBody = protocol === 'responses'
        ? {
            model: cfg.model,
            input: '你好',
            max_output_tokens: 64,
            tools: toResponsesTools([pingTool]),
            stream: false,
          }
        : {
            model: cfg.model,
            messages: [{ role: 'user', content: '你好' }],
            max_tokens: 16,
            tools: [pingTool],
          };
      const res = await Promise.race([
          postChat(protocol, probeBody, fullCfg, signal),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('探测超时(20s)')), 20_000)),
      ]);
      const supported = protocol === 'responses'
        ? (Array.isArray(res?.output) || typeof res?.output_text === 'string')
        : typeof res?.choices?.[0]?.message !== 'undefined';
      try {
        localStorage.setItem(TOOLS_SUPPORT_KEY, JSON.stringify({ baseURL: cfg.baseURL, model: cfg.model, protocol, supported, ts: Date.now() }));
      } catch { /* 缓存失败不影响探测结果 */ }
      return supported;
    } catch (e: any) {
      // 接口明确拒绝 tools（HTTP 业务错误）→ 缓存"不支持"；网络类故障 → 不缓存，下次再探
      const isHttpVerdict = e instanceof Error && /AI 接口返回 HTTP/.test(e.message);
      if (isHttpVerdict) {
        try {
          localStorage.setItem(TOOLS_SUPPORT_KEY, JSON.stringify({ baseURL: cfg.baseURL, model: cfg.model, protocol, supported: false, ts: Date.now() }));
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

// ==================== 请求链路（错误分类 / 退避重试 / 中转兜底） ====================

/** 瞬时故障重试：最多重试次数（不含首次）与指数退避基数/上限 */
const NET_RETRY_MAX = 2;
const NET_RETRY_BASE_MS = 800;
const NET_RETRY_MAX_DELAY_MS = 8000;
/** 流式半截断流自动续写：最多续写次数 */
const STREAM_CONTINUE_MAX = 2;
const STREAM_CONTINUE_PROMPT = '上一条回复因网络连接中断而未能完整输出，请直接从被截断处继续输出剩余内容：不要重复已经输出的内容，不要道歉或解释，不要重新开头。';

/** 供测试临时覆盖退避时长/续写上限（生产不调用；传 null 恢复默认） */
let _retryTimingOverride: { baseDelayMs?: number; maxDelayMs?: number; streamContinueMax?: number } | null = null;
export function __setAiRetryTimingForTest(t: { baseDelayMs?: number; maxDelayMs?: number; streamContinueMax?: number } | null): void {
  _retryTimingOverride = t;
}

/** 失败归类：network=网络层；interrupted=流式零内容断流；http=HTTP 状态；format=协议/格式不兼容；business=接口业务失败；config=本地配置问题 */
type AiErrorKind = 'network' | 'interrupted' | 'http' | 'format' | 'business' | 'config';
interface AiTaggedError extends Error {
  aiKind?: AiErrorKind;
  aiStatus?: number;
  aiRetryAfterMs?: number;
}

function tagAiError(err: Error, kind: AiErrorKind, extra?: { status?: number; retryAfterMs?: number }): AiTaggedError {
  const e = err as AiTaggedError;
  e.aiKind = kind;
  if (extra?.status !== undefined) e.aiStatus = extra.status;
  if (extra?.retryAfterMs !== undefined) e.aiRetryAfterMs = extra.retryAfterMs;
  return e;
}
function aiFormatError(message: string): AiTaggedError {
  return tagAiError(new Error(message), 'format');
}
function aiBusinessError(message: string): AiTaggedError {
  return tagAiError(new Error(message), 'business');
}
function aiConfigError(message: string): AiTaggedError {
  return tagAiError(new Error(message), 'config');
}
function aiInterruptedError(message: string): AiTaggedError {
  return tagAiError(new Error(message), 'interrupted');
}

/** 用户主动停止（AbortSignal）判定；与网络层错误区分，绝不重试 */
function isAbortError(e: any, signal?: AbortSignal): boolean {
  return !!signal?.aborted || e?.name === 'AbortError';
}
function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('请求已取消', 'AbortError');
  const e = new Error('请求已取消');
  e.name = 'AbortError';
  return e;
}

/** 可重试 HTTP 状态：超时(408)、过早(425)、限流(429) 与 5xx（含 529 过载） */
function isRetryableHttpStatus(status?: number): boolean {
  if (typeof status !== 'number') return false;
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/** 解析 Retry-After（秒数或 HTTP 日期）→ 毫秒等待建议 */
function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
  const ts = Date.parse(text);
  if (!Number.isNaN(ts)) return Math.max(0, ts - Date.now());
  return undefined;
}

function createHttpError(status: number, text: string, headers?: Headers): AiTaggedError {
  const retryAfterMs = parseRetryAfterMs(headers?.get?.('retry-after'));
  return tagAiError(new Error(`AI 接口返回 HTTP ${status}: ${text.slice(0, 200)}`), 'http', { status, retryAfterMs });
}

/** 判断是否网络层故障（TypeError/断流关键词；已归类的错误按 kind 判定） */
function looksLikeNetworkError(e: any): boolean {
  if (!e) return false;
  if (e.aiKind) return e.aiKind === 'network';
  if (typeof TypeError !== 'undefined' && e instanceof TypeError) return true;
  return /failed to fetch|networkerror|network error|load failed|network request failed|fetch failed|socket hang up|connection (?:reset|closed|aborted|refused)|econnreset|econnrefused|etimedout|terminated|err_network|premature close/i.test(String(e?.message || ''));
}

/** 仅网络层故障 / 流式零内容断流 / 408·425·429·5xx 允许自动重试；其余（4xx 业务/格式/配置/中止）不重试 */
function isRetryableAiError(e: any): boolean {
  if (!e) return false;
  if (e.aiKind === 'http') return isRetryableHttpStatus(e.aiStatus);
  if (e.aiKind === 'network' || e.aiKind === 'interrupted') return true;
  if (e.aiKind) return false;
  return looksLikeNetworkError(e);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(makeAbortError()); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(makeAbortError()); };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 第 attempt 次重试（0 起）的等待时长：指数退避与 Retry-After 取大，封顶防长时间卡住 */
function retryDelayMs(attempt: number, err: any): number {
  const base = _retryTimingOverride?.baseDelayMs ?? NET_RETRY_BASE_MS;
  const max = _retryTimingOverride?.maxDelayMs ?? NET_RETRY_MAX_DELAY_MS;
  const backoff = Math.round(base * (2 ** attempt));
  const hinted = typeof err?.aiRetryAfterMs === 'number' && err.aiRetryAfterMs > 0 ? err.aiRetryAfterMs : 0;
  return Math.min(max, Math.max(backoff, hinted));
}

/** 流式失败是否属于「该端点/网关不适配流式」（只有这类错误才在本页标记跳过流式；网络抖动/429/5xx 不标记） */
function isStreamProtocolFailure(e: any): boolean {
  if (!e) return false;
  if (e.aiKind === 'http') {
    const s = e.aiStatus;
    if (s === 501) return true;
    return typeof s === 'number' && s >= 400 && s < 500 && s !== 401 && s !== 403 && s !== 408 && s !== 429;
  }
  return e.aiKind === 'format';
}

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
  const isNetworkErr = looksLikeNetworkError(err);
  if (!isNetworkErr) return err instanceof Error ? err : new Error(String(err));
  const via = hasRelay
    ? '自动中转重试也失败了'
    : '且当前未配置中转站点池';
  return new Error(
    `AI 接口请求失败（疑似浏览器跨域/网络拦截，${via}）。` +
    (hasRelay ? '' : '解决办法：在 设置→通用配置 的中转站点池中添加一个中转站，或更换支持浏览器跨域(CORS)的 API 地址（DeepSeek/Kimi/GLM/OpenAI 官方接口均可直连）。')
  );
}

interface AiRequestTarget {
  url: string;
  viaRelay: boolean;
}

/** 按请求模式生成线路候选：direct=[直连]；relay=[中转]；auto=[直连, 中转(已配置时)] */
function resolveRequestTargets(
  protocol: AiProtocol,
  cfg: { baseURL: string; requestMode: AiRequestMode }
): AiRequestTarget[] {
  const directUrl = `${joinBase(cfg.baseURL)}${endpointPath(protocol)}`;
  const relay = pickRelayBase();
  if (cfg.requestMode === 'relay') {
    if (!relay) throw aiConfigError('请求模式为"强制中转"，但中转站点池未配置或未启用（设置→通用设置）');
    return [{ url: `${relay}/kisamaproxy/${directUrl}`, viaRelay: true }];
  }
  if (cfg.requestMode === 'auto' && relay) {
    return [
      { url: directUrl, viaRelay: false },
      { url: `${relay}/kisamaproxy/${directUrl}`, viaRelay: true },
    ];
  }
  return [{ url: directUrl, viaRelay: false }];
}

/**
 * 统一请求恢复循环（chat 与流式共用）：
 * - 瞬时故障（网络层 / 流式零内容断流 / 408·425·429·5xx）按指数退避自动重试，总尝试次数 ≤ NET_RETRY_MAX+1；
 * - auto 模式直连遇非 HTTP 错误（网络/CORS/格式/断流）先切中转线路（占一次尝试预算，立即切换不等待）；
 * - 4xx 业务错误、格式错误、用户中止不重试；
 * - 重试用尽后 auto 模式的纯网络错误仍包装为原有跨域提示（文案不变）。
 */
async function postWithRecovery<T>(
  protocol: AiProtocol,
  cfg: { baseURL: string; apiKey?: string; requestMode: AiRequestMode },
  signal: AbortSignal | undefined,
  send: (targetUrl: string) => Promise<T>
): Promise<T> {
  const targets = resolveRequestTargets(protocol, cfg);
  let idx = 0;
  let lastError: any;
  for (let attempt = 0; attempt <= NET_RETRY_MAX; attempt++) {
    const target = targets[idx];
    try {
      return await send(target.url);
    } catch (e: any) {
      lastError = e;
      if (isAbortError(e, signal)) throw e;
      // auto：直连非 HTTP 业务错误 → 先切中转线路重试（沿用既有语义；占一次尝试名额）
      if (!target.viaRelay && idx < targets.length - 1 && e?.aiKind !== 'http' && attempt < NET_RETRY_MAX) {
        idx++;
        console.warn(`[ai] 直连失败，切换中转线路重试：${e?.message || e}`);
        continue;
      }
      if (!isRetryableAiError(e) || attempt >= NET_RETRY_MAX) break;
      const delay = retryDelayMs(attempt, e);
      console.warn(`[ai] 请求临时失败（${e?.message || e}），${delay}ms 后重试（${attempt + 1}/${NET_RETRY_MAX}）`);
      await sleepWithAbort(delay, signal);
    }
  }
  if (cfg.requestMode === 'auto' && looksLikeNetworkError(lastError)) {
    throw networkErrorHint(lastError, targets.some(t => t.viaRelay));
  }
  throw lastError;
}

async function postChat(
  protocol: AiProtocol,
  body: Record<string, any>,
  cfg: { baseURL: string; apiKey: string; requestMode: AiRequestMode },
  signal?: AbortSignal
): Promise<any> {
  const payload = sanitizeRequestBody(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;
  return postWithRecovery(protocol, cfg, signal, async (target) => {
    const res = await fetch(target, { method: 'POST', headers, body: payload, signal });
    const text = await res.text();
    if (!res.ok) {
      throw createHttpError(res.status, text, res.headers);
    }
    let json: any;
    try { json = JSON.parse(text); } catch {
      throw aiFormatError(`AI 接口响应不是 JSON: ${text.slice(0, 150)}`);
    }
    validateResponseJson(protocol, json, text);
    return json;
  });
}

// ==================== 供应商模型探测 / 可用性测试 ====================

export interface AiEndpointConfig {
  baseURL: string;
  apiKey?: string;
  requestMode?: string;
  protocol?: string;
}

function normalizeEndpoint(cfg: AiEndpointConfig): { baseURL: string; apiKey: string; requestMode: AiRequestMode; protocol: AiProtocol } {
  const mode = cfg.requestMode === 'direct' || cfg.requestMode === 'relay' || cfg.requestMode === 'auto' ? cfg.requestMode : 'auto';
  return {
    baseURL: String(cfg.baseURL || '').trim(),
    apiKey: String(cfg.apiKey || '').trim(),
    requestMode: mode,
    protocol: normalizeProtocol(cfg.protocol),
  };
}

/** 解析 /models 响应：兼容 {data:[{id}]} / {models:[{name}]} / 纯数组 */
export function parseModelList(json: any): string[] {
  const raw: any[] = Array.isArray(json)
    ? json
    : Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
  const ids: string[] = raw
    .map((item: any) => typeof item === 'string' ? item : (item?.id || item?.name || item?.model || ''))
    .map((s: any) => String(s || '').trim())
    .filter((s: string) => !!s);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/**
 * 主动探测供应商可用模型名（GET {baseURL}/models）。
 * 直连 / 自动中转 / 强制中转的跨域策略与 postChat 一致。
 */
export async function listProviderModels(cfg: AiEndpointConfig, signal?: AbortSignal): Promise<string[]> {
  const ep = normalizeEndpoint(cfg);
  if (!ep.baseURL) throw new Error('请先填写接口地址');
  const url = `${joinBase(cfg.baseURL)}/models`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ep.apiKey) headers['Authorization'] = `Bearer ${ep.apiKey}`;

  const getOnce = async (target: string): Promise<string[]> => {
    const res = await fetch(target, { method: 'GET', headers, signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`模型探测接口返回 HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    let json: any;
    try { json = JSON.parse(text); } catch {
      throw new Error(`模型探测接口响应不是 JSON: ${text.slice(0, 150)}`);
    }
    return parseModelList(json);
  };

  if (ep.requestMode === 'direct') return getOnce(url);

  const relay = pickRelayBase();
  if (ep.requestMode === 'relay') {
    if (!relay) throw new Error('请求模式为"强制中转"，但中转站点池未配置或未启用（设置→通用设置）');
    return getOnce(`${relay}/kisamaproxy/${url}`);
  }

  try {
    return await getOnce(url);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    if (e instanceof Error && /HTTP/.test(e.message)) throw e;
    if (!relay) throw networkErrorHint(e, false);
    try {
      return await getOnce(`${relay}/kisamaproxy/${url}`);
    } catch (e2: any) {
      if (signal?.aborted) throw e2;
      throw networkErrorHint(e2, true);
    }
  }
}

export interface AiModelTestResult {
  ok: boolean;
  latencyMs: number;
  reply?: string;
  error?: string;
}

/** 用一次极小的请求（按供应商协议走 chat/completions 或 responses）测试指定模型是否可用（20s 超时） */
export async function testModelAvailability(
  cfg: AiEndpointConfig,
  model: string,
  signal?: AbortSignal
): Promise<AiModelTestResult> {
  const ep = normalizeEndpoint(cfg);
  const started = Date.now();
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, 20_000);
  try {
    if (!ep.baseURL) throw new Error('请先填写接口地址');
    if (!String(model || '').trim()) throw new Error('模型名不能为空');
    const body = ep.protocol === 'responses'
      ? { model: model.trim(), input: 'ping', max_output_tokens: 64, stream: false }
      : { model: model.trim(), messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, temperature: 0, stream: false };
    const res = await postChat(ep.protocol, body, ep, ctrl.signal);
    const reply = ep.protocol === 'responses'
      ? mapResponsesResponse(res).content
      : res?.choices?.[0]?.message?.content;
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: typeof reply === 'string' ? reply.slice(0, 80) : undefined,
    };
  } catch (e: any) {
    const message = timedOut
      ? '请求超时（20s）'
      : (e?.name === 'AbortError' ? '已取消' : (e?.message || String(e)));
    return { ok: false, latencyMs: Date.now() - started, error: message };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

/** 从字符串/数组/对象容错提取思考链文本（兼容 reasoning_content / reasoning 等字段形态） */
function extractReasoningField(v: any): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v.map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      if (typeof item.text === 'string') return item.text;
      if (typeof item.summary_text === 'string') return item.summary_text;
      if (typeof item.content === 'string') return item.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (v && typeof v === 'object') {
    return extractReasoningField((v as any).text ?? (v as any).content ?? (v as any).summary);
  }
  return '';
}

/** OpenAI 兼容响应里的思考链（DeepSeek/Kimi/GLM 等常用 reasoning_content，部分网关用 reasoning/thinking） */
function reasoningFromChatMessage(msg: any): string | null {
  // 逐个候选字段取首个非空值（避免 reasoning_content: '' 遮蔽同响应里的 reasoning 字段）
  for (const field of [msg?.reasoning_content, msg?.reasoning, msg?.thinking]) {
    const text = extractReasoningField(field);
    if (text) return text;
  }
  return null;
}

/** 拼接多段续写累计的思考链（续写轮之间以换行分隔） */
function joinReasoningParts(base: string | null | undefined, next: string | null | undefined): string | null {
  const parts = [base, next].filter((s): s is string => !!s);
  return parts.length ? parts.join('\n') : null;
}

/** Responses API reasoning item 的文本：优先 summary，缺失时回退 content */
function reasoningFromResponsesItem(item: any): string {
  if (!item || typeof item !== 'object' || item.type !== 'reasoning') return '';
  const collect = (arr: any): string => {
    if (!Array.isArray(arr)) return '';
    return arr
      .map((part: any) => {
        if (!part || typeof part !== 'object') return '';
        if (typeof part.text === 'string') return part.text;
        if (typeof part.summary_text === 'string') return part.summary_text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  };
  return collect(item.summary) || collect(item.content);
}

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
    reasoning: reasoningFromChatMessage(msg),
    toolCalls: tcs,
    finished: json?.choices?.[0]?.finish_reason === 'stop' && tcs.length === 0,
  };
}

/** Responses API 响应 → 统一 AiChatResponse（output 里提取 reasoning 文本、message 文本与 function_call 工具调用） */
function mapResponsesResponse(json: any): AiChatResponse {
  let content = '';
  const reasoningParts: string[] = [];
  const tcs: AiToolCall[] = [];
  const output = Array.isArray(json?.output) ? json.output : [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      const r = reasoningFromResponsesItem(item);
      if (r) reasoningParts.push(r);
    } else if (item.type === 'message') {
      const parts = Array.isArray(item.content) ? item.content : [];
      for (const part of parts) {
        if (part && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
          content += part.text;
        }
      }
    } else if (item.type === 'function_call') {
      tcs.push({
        id: String(item.call_id || item.id || `call_${Math.random().toString(36).slice(2)}`),
        name: String(item.name || ''),
        args: String(item.arguments || '{}'),
      });
    }
  }
  if (!content && typeof json?.output_text === 'string') content = json.output_text;
  return {
    content: content || null,
    reasoning: reasoningParts.join('\n') || null,
    toolCalls: tcs,
    finished: tcs.length === 0 && (json?.status === undefined || json?.status === 'completed'),
  };
}

/** 发起一次对话补全（支持 tools），按供应商协议走 /chat/completions 或 /responses。 */
export async function chat(
  messages: AiChatMessage[],
  signal?: AbortSignal,
  opts?: { tools?: AiToolSchema[]; maxTokens?: number }
): Promise<AiChatResponse> {
  const cfg = loadAiConfig();
  if (!cfg) {
    throw aiConfigError('尚未配置 AI 接口：点击助手面板右上角 ⚙️ 填写接口地址、API Key 与模型名');
  }
  const protocol = normalizeProtocol(cfg.protocol);
  const body = buildRequestBody(protocol, cfg, messages, opts, false);
  const json = await postChat(protocol, body, cfg, signal);
  return protocol === 'responses' ? mapResponsesResponse(json) : mapChatResponse(json);
}

// ==================== 流式输出（SSE 逐字） ====================

export interface ChatStreamOptions {
  tools?: AiToolSchema[];
  maxTokens?: number;
  /** 每收到内容增量时回调，参数为累计全文（UI 直接整体替换渲染） */
  onDelta?: (fullText: string) => void;
  /** 每收到思考链增量时回调，参数为累计全文 */
  onReasoningDelta?: (fullText: string) => void;
}

/**
 * 内存级降级标记：接口/中转对 stream:true 给出非 SSE 响应（网关整体缓冲）时记录
 * 「协议|baseURL」键，同一端点本页面会话内不再反复尝试流式（直接走 chat 非流式）。
 * 网络类瞬时故障不置位；切换协议或接口地址后自动重新尝试流式。
 */
let streamUnavailableKey = '';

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

/** 消费 SSE 响应体：增量回调 onDelta/onReasoningDelta，结束后返回与 chat() 相同结构的 AiChatResponse */
async function consumeSseStream(
  res: Response,
  onDelta: (full: string) => void,
  onReasoningDelta?: (full: string) => void
): Promise<AiChatResponse> {
  const reader = res.body?.getReader();
  if (!reader) throw aiFormatError('AI 流式响应不可读（response.body 为空）');
  const decoder = new TextDecoder('utf-8');
  let content = '';
  let reasoning = '';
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
    const reasoningDelta = extractReasoningField(delta.reasoning_content) || extractReasoningField(delta.reasoning);
    if (reasoningDelta.length) {
      reasoning += reasoningDelta;
      onReasoningDelta?.(reasoning);
    }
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
    try { void reader.cancel().catch(() => { /* 已断开 */ }); } catch { /* 已断开 */ }
    if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) throw e;
    interrupted = e?.message || String(e);
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }

  const toolCalls = assembleStreamToolCalls(toolAcc);
  const terminal = doneSent || !!finishReason;
  // 断流且什么都没收到 → 报错走重试/降级；已收到部分内容 → 返回并置 interrupted（chatStream 据此自动续写）
  if (!terminal && !content && !reasoning && toolCalls.length === 0) {
    throw aiInterruptedError(`AI 流式响应中断${interrupted ? `：${interrupted}` : '（连接提前关闭）'}`);
  }
  if (interrupted) console.warn('[ai] SSE 中断，返回已接收部分内容:', interrupted);
  return {
    content: content || null,
    reasoning: reasoning || null,
    toolCalls,
    finished: finishReason === 'stop' && toolCalls.length === 0,
    ...(interrupted && !terminal ? { interrupted: true } : {}),
  };
}

/**
 * 消费 Responses API 的 SSE 事件流：
 * - response.output_text.delta 增量文本 → onDelta 累计全文；
 * - response.reasoning_summary_text.delta / reasoning_text.delta → onReasoningDelta 累计思考链；
 * - response.output_item.added / function_call_arguments.delta / done 组装 function_call；
 * - response.completed / incomplete 携带完整 response.output 作为权威兜底（兼容只发终态事件的网关）。
 */
async function consumeResponsesSseStream(
  res: Response,
  onDelta: (full: string) => void,
  onReasoningDelta?: (full: string) => void
): Promise<AiChatResponse> {
  const reader = res.body?.getReader();
  if (!reader) throw aiFormatError('AI 流式响应不可读（response.body 为空）');
  const decoder = new TextDecoder('utf-8');
  let content = '';
  let reasoning = '';
  let finalResponse: any = null;
  let sawDone = false;
  let streamError: string | null = null;
  let interrupted: string | null = null;
  const callAcc = new Map<string, { id: string; name: string; args: string; order: number }>();

  const findByKey = (itemId?: string, outputIndex?: number) => {
    if (itemId && callAcc.has(itemId)) return callAcc.get(itemId)!;
    if (typeof outputIndex === 'number') {
      for (const v of callAcc.values()) if (v.order === outputIndex) return v;
    }
    return null;
  };
  const upsertCall = (key: string, item: any, fallbackOrder: number) => {
    let acc = callAcc.get(key);
    if (!acc) {
      acc = { id: '', name: '', args: '', order: fallbackOrder };
      callAcc.set(key, acc);
    }
    if (item?.call_id) acc.id = String(item.call_id);
    else if (item?.id && !acc.id) acc.id = String(item.id);
    if (item?.name) acc.name = String(item.name);
    if (typeof item?.arguments === 'string' && item.arguments) acc.args = item.arguments;
    return acc;
  };

  const handleData = (data: string) => {
    if (!data) return;
    if (data === '[DONE]') { sawDone = true; return; }
    let json: any;
    try { json = JSON.parse(data); } catch { return; } // 个别网关注入的非 JSON 心跳行
    const type = String(json?.type || '');
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta' || type === 'response.reasoning.delta') {
      if (typeof json.delta === 'string' && json.delta.length) {
        reasoning += json.delta;
        onReasoningDelta?.(reasoning);
      }
      return;
    }
    if (type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_text.done') {
      // 兼容只发 done 不发 delta 的网关
      if (!reasoning && typeof json.text === 'string' && json.text.length) {
        reasoning = json.text;
        onReasoningDelta?.(reasoning);
      }
      return;
    }
    if (type === 'response.output_text.delta' || type === 'output_text.delta') {
      if (typeof json.delta === 'string' && json.delta.length) {
        content += json.delta;
        onDelta(content);
      }
      return;
    }
    if (type === 'response.output_text.done') {
      // 兼容只发 done 不发 delta 的网关：已无累计文本时用完整文本兜底
      if (!content && typeof json.text === 'string' && json.text.length) {
        content = json.text;
        onDelta(content);
      }
      return;
    }
    if (type === 'response.output_item.added') {
      const item = json.item;
      if (item?.type === 'function_call') {
        const idx = typeof json.output_index === 'number' ? json.output_index : callAcc.size;
        const key = String(item.id || `idx:${idx}`);
        const acc = upsertCall(key, item, idx);
        acc.order = idx;
      }
      return;
    }
    if (type === 'response.function_call_arguments.delta') {
      const idx = typeof json.output_index === 'number' ? json.output_index : undefined;
      const acc = findByKey(typeof json.item_id === 'string' ? json.item_id : undefined, idx);
      if (acc && typeof json.delta === 'string') acc.args += json.delta;
      return;
    }
    if (type === 'response.function_call_arguments.done') {
      const idx = typeof json.output_index === 'number' ? json.output_index : undefined;
      const acc = findByKey(typeof json.item_id === 'string' ? json.item_id : undefined, idx);
      if (acc && typeof json.arguments === 'string') acc.args = json.arguments;
      return;
    }
    if (type === 'response.output_item.done') {
      const item = json.item;
      if (item?.type === 'function_call') {
        const idx = typeof json.output_index === 'number' ? json.output_index : callAcc.size;
        const key = String(item.id || `idx:${idx}`);
        const acc = callAcc.get(key)
          || findByKey(typeof item.id === 'string' ? item.id : undefined, idx)
          || upsertCall(key, item, idx);
        if (item.call_id) acc.id = String(item.call_id);
        if (item.name) acc.name = String(item.name);
        if (typeof item.arguments === 'string') acc.args = item.arguments || acc.args;
      }
      return;
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      finalResponse = json.response || finalResponse;
      sawDone = true;
      return;
    }
    if (type === 'response.failed') {
      finalResponse = json.response || finalResponse;
      streamError = String(finalResponse?.error?.message || json?.error?.message || finalResponse?.incomplete_details?.reason || '响应失败');
      return;
    }
    if (type === 'error') {
      streamError = String(json?.error?.message || json?.message || '流式响应错误');
    }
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
    try { void reader.cancel().catch(() => { /* 已断开 */ }); } catch { /* 已断开 */ }
    if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) throw e;
    interrupted = e?.message || String(e);
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }

  if (streamError) throw aiBusinessError(`AI 流式响应失败：${streamError}`);

  let finalParsed: AiChatResponse | null = null;
  if (finalResponse && typeof finalResponse === 'object') {
    if (finalResponse.status === 'failed') {
      throw aiBusinessError(`AI 流式响应失败：${finalResponse?.error?.message || finalResponse?.incomplete_details?.reason || '响应失败'}`);
    }
    try { finalParsed = mapResponsesResponse(finalResponse); } catch { finalParsed = null; }
    if (finalParsed?.content && !content) {
      content = finalParsed.content;
      onDelta(content);
    }
    if (finalParsed?.reasoning && (!reasoning || finalParsed.reasoning.length > reasoning.length)) {
      reasoning = finalParsed.reasoning;
      onReasoningDelta?.(reasoning);
    }
  }

  // 工具调用优先用最终 response.output（权威完整）；缺失时回退事件流累计
  const toolCalls: AiToolCall[] = finalParsed?.toolCalls?.length
    ? finalParsed.toolCalls
    : [...callAcc.values()]
        .filter(a => !!a.name)
        .sort((a, b) => a.order - b.order)
        .map(a => ({
          id: a.id || `call_${Math.random().toString(36).slice(2)}`,
          name: a.name,
          args: a.args || '{}',
        }));

  // 断流且什么都没收到 → 报错走重试/降级；已收到部分内容 → 返回并置 interrupted（chatStream 据此自动续写）
  const terminal = sawDone || !!finalResponse;
  if (!terminal && !content && !reasoning && toolCalls.length === 0) {
    throw aiInterruptedError(`AI 流式响应中断${interrupted ? `：${interrupted}` : '（连接提前关闭）'}`);
  }
  if (interrupted) console.warn('[ai] Responses SSE 中断，返回已接收部分内容:', interrupted);
  const status = finalResponse?.status;
  return {
    content: content || null,
    reasoning: reasoning || null,
    toolCalls,
    finished: toolCalls.length === 0 && (status === undefined || status === 'completed'),
    ...(interrupted && !terminal ? { interrupted: true } : {}),
  };
}

/** 流式请求链路：与 postChat 共用恢复循环（退避重试 / auto 切中转），逐块回调 onDelta */
async function postStream(
  protocol: AiProtocol,
  body: Record<string, any>,
  cfg: { baseURL: string; apiKey: string; requestMode: AiRequestMode },
  signal: AbortSignal | undefined,
  onDelta: (full: string) => void,
  onReasoningDelta?: (full: string) => void
): Promise<AiChatResponse> {
  const payload = sanitizeRequestBody(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;

  return postWithRecovery(protocol, cfg, signal, async (target) => {
    const res = await fetch(target, { method: 'POST', headers, body: payload, signal });
    if (!res.ok) {
      const text = await res.text();
      throw createHttpError(res.status, text, res.headers);
    }
    const ctype = String(res.headers.get('content-type') || '');
    if (!/text\/event-stream/i.test(ctype)) {
      // 200 但不是 SSE：网关/中转整体缓冲了响应 → 按普通 JSON 解析（本次成功，仅标记后续不再流式）
      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch {
        throw aiFormatError(`AI 接口响应不是 JSON: ${text.slice(0, 150)}`);
      }
      validateResponseJson(protocol, json, text);
      const resp = protocol === 'responses' ? mapResponsesResponse(json) : mapChatResponse(json);
      streamUnavailableKey = `${protocol}|${cfg.baseURL}`;
      if (resp.reasoning) onReasoningDelta?.(resp.reasoning);
      if (resp.content) onDelta(resp.content);
      return resp;
    }
    return protocol === 'responses'
      ? consumeResponsesSseStream(res, onDelta, onReasoningDelta)
      : consumeSseStream(res, onDelta, onReasoningDelta);
  });
}

/**
 * 发起一次流式对话补全（支持 tools），逐字回调，返回值与 chat() 同构。
 * - 流式响应半截断流（已收到部分文本）时自动拼接续写请求，最多 STREAM_CONTINUE_MAX 次；
 * - 续写仍失败但已有输出 → 返回 { interrupted: true, content: 已收到部分 }，不清空已输出内容；
 * - 首次请求零输出失败 → 降级非流式重试一次（仅协议/格式类失败才标记本页跳过流式）。
 */
export async function chatStream(
  messages: AiChatMessage[],
  signal?: AbortSignal,
  opts?: ChatStreamOptions
): Promise<AiChatResponse> {
  const cfg = loadAiConfig();
  if (!cfg) {
    throw aiConfigError('尚未配置 AI 接口：点击助手面板右上角 ⚙️ 填写接口地址、API Key 与模型名');
  }
  const protocol = normalizeProtocol(cfg.protocol);
  const streamKey = `${protocol}|${cfg.baseURL}`;
  // 已知不支持流式 / 无增量回调需求 → 直接走非流式老路
  if ((!opts?.onDelta && !opts?.onReasoningDelta) || streamUnavailableKey === streamKey) {
    return chat(messages, signal, opts);
  }

  const continueMax = Math.max(0, Math.floor(_retryTimingOverride?.streamContinueMax ?? STREAM_CONTINUE_MAX));
  let accContent = '';
  let accReasoning: string | null = null;
  let continued = false;
  let requestMessages = messages;
  let emittedContent = '';
  let emittedReasoning = '';

  const callStream = (reqMessages: AiChatMessage[]): Promise<AiChatResponse> => {
    emittedContent = '';
    emittedReasoning = '';
    const body = buildRequestBody(protocol, cfg, reqMessages, opts, true);
    return postStream(
      protocol,
      body,
      cfg,
      signal,
      (partial) => {
        emittedContent = partial;
        opts?.onDelta?.(accContent + partial);
      },
      opts?.onReasoningDelta
        ? (partial) => {
            emittedReasoning = partial;
            opts.onReasoningDelta?.(joinReasoningParts(accReasoning, partial) || '');
          }
        : undefined
    );
  };

  let round = 0;
  try {
    let resp: AiChatResponse | null = null;
    for (;;) {
      resp = await callStream(requestMessages);
      accContent += resp.content || '';
      accReasoning = joinReasoningParts(accReasoning, resp.reasoning);
      if (!resp.interrupted) break;
      // 半截断流：丢弃不完整 toolCalls，保留已累计文本/思考链继续请求剩余部分
      if (round >= continueMax) {
        return {
          content: accContent || null,
          reasoning: accReasoning,
          toolCalls: [],
          finished: false,
          interrupted: true,
          ...(continued ? { continued: true } : {}),
        };
      }
      round++;
      continued = true;
      const nextMessages: AiChatMessage[] = [...messages];
      if (accContent) nextMessages.push({ role: 'assistant', content: accContent });
      nextMessages.push({ role: 'user', content: STREAM_CONTINUE_PROMPT });
      requestMessages = nextMessages;
    }
    return {
      content: accContent || null,
      reasoning: accReasoning,
      toolCalls: resp?.toolCalls || [],
      finished: !!resp?.finished,
      ...(continued ? { continued: true } : {}),
    };
  } catch (e: any) {
    if (isAbortError(e, signal) || signal?.aborted) throw e;
    // 续写阶段失败但此前已有输出（或本轮已流出部分增量）→ 保留内容返回，不清空重置
    if (round > 0 && (accContent || accReasoning || emittedContent || emittedReasoning)) {
      return {
        content: (accContent + emittedContent) || null,
        reasoning: joinReasoningParts(accReasoning, emittedReasoning || null),
        toolCalls: [],
        finished: false,
        interrupted: true,
        continued: true,
      };
    }
    // 首次流式失败且未产出内容 → 降级非流式重试一次（最坏情况 = 原一次性体验）
    const resp = await chat(messages, signal, { tools: opts.tools, maxTokens: opts.maxTokens });
    // 仅协议/格式类失败说明该接口/网关不适配流式 → 本页不再尝试；网络抖动/429/5xx/断流不标记
    if (isStreamProtocolFailure(e)) {
      streamUnavailableKey = streamKey;
    }
    if (resp.reasoning) opts.onReasoningDelta?.(resp.reasoning);
    if (resp.content) opts.onDelta?.(resp.content);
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
