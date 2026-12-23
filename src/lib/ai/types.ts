// src/lib/ai/types.ts
// AI 助手共享类型与配置存取（脑/眼/手三方共用的最小契约）

import { scheduleConfigSync } from '../config-sync-scheduler';

export type AiRequestMode = 'direct' | 'auto' | 'relay';

/** AI 接口协议：chat=OpenAI Chat Completions（默认，兼容旧配置）/ responses=OpenAI Responses API */
export type AiProtocol = 'chat' | 'responses';

/** 归一化协议字段：未知/缺省一律回退 chat（保证旧配置与旧备份包继续可用） */
export function normalizeProtocol(v: unknown): AiProtocol {
  return v === 'responses' ? 'responses' : 'chat';
}

/** 方案 B：AgentClient 节点远程工具配置（kisama_ai_config.nodeTools） */
export interface NodeToolsConfig {
  /** 总开关：开启后向模型注入 node* 静态顶层工具 */
  enabled: boolean;
  /** 只读模式：仅允许只读节点工具，写入/破坏性工具在确认层与 executor 双重拒绝 */
  readOnlyOnly: boolean;
  /** 写入/破坏性节点工具执行前逐次弹确认（默认开） */
  confirmDangerous: boolean;
}

export const DEFAULT_NODE_TOOLS_CONFIG: NodeToolsConfig = {
  enabled: false,
  readOnlyOnly: false,
  confirmDangerous: true,
};

export function normalizeNodeToolsConfig(raw: unknown): NodeToolsConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<NodeToolsConfig>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_NODE_TOOLS_CONFIG.enabled,
    readOnlyOnly: typeof r.readOnlyOnly === 'boolean' ? r.readOnlyOnly : DEFAULT_NODE_TOOLS_CONFIG.readOnlyOnly,
    confirmDangerous: typeof r.confirmDangerous === 'boolean' ? r.confirmDangerous : DEFAULT_NODE_TOOLS_CONFIG.confirmDangerous,
  };
}

/** 单个 API 供应商及其模型清单 */
export interface AiProvider {
  id: string;
  name: string;
  /** OpenAI 兼容接口地址，如 https://api.deepseek.com/v1 */
  baseURL: string;
  apiKey: string;
  /** 请求模式：direct 直连 / auto 直连失败自动走中转池 / relay 强制走中转池 */
  requestMode: AiRequestMode;
  /** 接口协议：chat=/chat/completions（默认兼容）/ responses=/responses（Responses API） */
  protocol: AiProtocol;
  models: string[];
  /** 该供应商最近选中的模型（切换供应商时恢复） */
  selectedModel?: string;
}

/**
 * AI 助手配置（localStorage: kisama_ai_config）。
 * 顶层 baseURL/apiKey/model/requestMode 始终与当前选中供应商/模型同步，
 * 保证旧版代码与旧版备份包继续可用；providers 为多供应商清单。
 */
export interface AiConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  requestMode: AiRequestMode;
  /** 当前供应商协议（顶层保持与活动供应商同步，供 llm.ts 读取） */
  protocol: AiProtocol;
  providers: AiProvider[];
  activeProviderId: string;
  /** 方案 B：节点远程工具（AgentClient 静态工具） */
  nodeTools: NodeToolsConfig;
}

export const AI_CONFIG_KEY = 'kisama_ai_config';

/**
 * 🔒 敏感字段判据（眼 snapshot 与手 executor 共用）：
 * 命中者快照只报"已填写"、read 返回掩码 —— 值绝不进入 AI 上下文
 */
export const SENSITIVE_RE = /(key|token|secret|pass|priv|pem|ecdsa|ecies|私钥|密钥|令牌|鉴权)/i;

function normalizeMode(v: unknown): AiRequestMode {
  return v === 'direct' || v === 'relay' || v === 'auto' ? v : 'auto';
}

/** 根据接口地址推导一个可读的供应商名（主机名），失败回退占位 */
export function providerNameFromURL(baseURL: string): string {
  try {
    const host = new URL(baseURL.trim()).hostname;
    return host || '未命名供应商';
  } catch {
    return baseURL.trim() ? '未命名供应商' : '新供应商';
  }
}

let providerSeq = 0;
export function newProviderId(): string {
  providerSeq += 1;
  return `p_${Date.now().toString(36)}_${providerSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 归一化配置：把旧版单供应商配置迁移为 providers 数组，补齐活动供应商/模型，
 * 并对字段做去空白/去重。无法构成有效配置（没有可用供应商/模型）返回 null。
 */
export function normalizeAiConfig(raw: Partial<AiConfig> | null | undefined): AiConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const providers: AiProvider[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(raw.providers)) {
    for (const item of raw.providers) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Partial<AiProvider>;
      const baseURL = String(p.baseURL || '').trim();
      if (!baseURL) continue;
      let id = String(p.id || '').trim() || newProviderId();
      if (seenIds.has(id)) id = newProviderId();
      seenIds.add(id);
      const modelsRaw = Array.isArray(p.models) ? p.models : [];
      const models = [...new Set(modelsRaw.map(m => String(m || '').trim()).filter(Boolean))];
      providers.push({
        id,
        name: String(p.name || '').trim() || providerNameFromURL(baseURL),
        baseURL,
        apiKey: String(p.apiKey || '').trim(),
        requestMode: normalizeMode(p.requestMode),
        protocol: normalizeProtocol(p.protocol),
        models,
        selectedModel: String(p.selectedModel || '').trim() || undefined,
      });
    }
  }
  const topBase = String(raw.baseURL || '').trim();
  const topModel = String(raw.model || '').trim();
  const topKey = String(raw.apiKey || '').trim();
  const topMode = normalizeMode(raw.requestMode);

  // 旧版单供应商配置（无 providers 字段）→ 迁移成默认供应商
  if (!providers.length) {
    if (!topBase || !topModel) return null;
    providers.push({
      id: 'legacy',
      name: providerNameFromURL(topBase),
      baseURL: topBase,
      apiKey: topKey,
      requestMode: topMode,
      protocol: normalizeProtocol(raw.protocol),
      models: [topModel],
      selectedModel: topModel,
    });
  }

  let activeProviderId = String(raw.activeProviderId || '').trim();
  let active = providers.find(p => p.id === activeProviderId)
    || providers.find(p => p.baseURL === topBase)
    || providers[0];
  activeProviderId = active.id;

  // 顶层 model 仍是事实来源：补进当前供应商（兼容旧配置/外部写入）
  if (topModel && !active.models.includes(topModel)) active.models.push(topModel);
  let activeModel = '';
  if (topModel && active.models.includes(topModel)) activeModel = topModel;
  else if (active.selectedModel && active.models.includes(active.selectedModel)) activeModel = active.selectedModel;
  else activeModel = active.models[0] || '';
  if (!activeModel) return null;
  active.selectedModel = activeModel;

  // 顶层字段以活动供应商为准；保留历史行为：都必须有 baseURL 与 model
  return {
    baseURL: active.baseURL,
    apiKey: active.apiKey,
    model: activeModel,
    requestMode: active.requestMode,
    protocol: active.protocol,
    providers,
    activeProviderId,
    nodeTools: normalizeNodeToolsConfig(raw.nodeTools),
  };
}

export function loadAiConfig(): AiConfig | null {
  try {
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (!raw) return null;
    return normalizeAiConfig(JSON.parse(raw) as Partial<AiConfig>);
  } catch {
    return null;
  }
}

export function saveAiConfig(config: AiConfig) {
  const normalized = normalizeAiConfig(config);
  if (!normalized) return;
  localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(normalized));
  // ☁️ AI 接口配置属用户配置意图（kisama_ai_config 进同步包 extraStorage）→ 数秒内上云
  scheduleConfigSync('ai-config');
}

/** 当前选中的供应商（配置已归一化，找不到时回退第一个） */
export function getActiveProvider(config: AiConfig): AiProvider | null {
  return config.providers.find(p => p.id === config.activeProviderId) || config.providers[0] || null;
}

/** 智能体可执行的单个动作（手词表） */
export type AiAction =
  | { type: 'click'; target: string; desc?: string }
  | { type: 'input'; target: string; value: string; desc?: string }
  | { type: 'clear'; target: string; desc?: string }
  | { type: 'navigate'; panel: AiNavigatePanel; tab?: string; node?: string; target?: string; desc?: string }
  | { type: 'read'; target?: string; desc?: string }
  | { type: 'theme'; mode: 'light' | 'dark' | 'auto'; desc?: string }
  | { type: 'wait'; ms?: number; desc?: string }
  | { type: 'answer'; text: string; desc?: string }
  | { type: 'api'; name: string; args?: Record<string, any>; desc?: string };

export type AiNavigatePanel =
  | 'node-form'
  | 'settings'
  | 'node-panel'
  | 'notifications'
  | 'recycle-bin'
  | 'agent-download';

/** 单步执行结果（回传给第 2 轮修复用） */
export interface AiActionResult {
  ok: boolean;
  error?: string;
  /** 执行后的关键观察（供 AI 判断状态） */
  observed?: string;
  /** 不进入自然语言观察的机器可读结果（如轻量资产探针命中范围） */
  meta?: Record<string, unknown>;
}

/** 智能体第 1/2 轮统一返回结构 */
export interface AiPlan {
  say: string;
  plan: AiAction[];
  needVerify?: boolean;
}

/** 给用户看的单步进度（trace 卡片用，ok=null 表示执行中） */
export interface AiTraceStep {
  label: string;
  ok: boolean | null;
  error?: string;
  observed?: string;
}
