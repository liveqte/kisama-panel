// src/lib/ai/types.ts
// AI 助手共享类型与配置存取（脑/眼/手三方共用的最小契约）

import { scheduleConfigSync } from '../config-sync-scheduler';

/** AI 助手配置（localStorage: kisama_ai_config） */
export interface AiConfig {
  /** OpenAI 兼容接口地址，如 https://api.deepseek.com/v1 */
  baseURL: string;
  apiKey: string;
  model: string;
  /** 请求模式：direct 直连 / auto 直连失败自动走中转池 / relay 强制走中转池 */
  requestMode: 'direct' | 'auto' | 'relay';
}

export const AI_CONFIG_KEY = 'kisama_ai_config';

/**
 * 🔒 敏感字段判据（眼 snapshot 与手 executor 共用）：
 * 命中者快照只报"已填写"、read 返回掩码 —— 值绝不进入 AI 上下文
 */
export const SENSITIVE_RE = /(key|token|secret|pass|priv|pem|ecdsa|ecies|私钥|密钥|令牌|鉴权)/i;

export function loadAiConfig(): AiConfig | null {
  try {
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AiConfig>;
    if (!parsed.baseURL || !parsed.model) return null;
    return {
      baseURL: parsed.baseURL,
      apiKey: parsed.apiKey || '',
      model: parsed.model,
      requestMode: parsed.requestMode || 'auto',
    };
  } catch {
    return null;
  }
}

export function saveAiConfig(config: AiConfig) {
  localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(config));
  // ☁️ AI 接口配置属用户配置意图（kisama_ai_config 进同步包 extraStorage）→ 数秒内上云
  scheduleConfigSync('ai-config');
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
