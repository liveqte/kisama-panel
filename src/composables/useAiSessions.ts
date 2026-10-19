// src/composables/useAiSessions.ts
// AI 助手会话持久化（模块级单例）：
// 沿用项目既有模式 —— 惰性数据 + 300ms 尾沿防抖落盘 + beforeunload/visibilitychange 强制 flush
// （参照 useNodes 的防抖落盘与 useNotificationCenter 的条目结构），localStorage 键 kisama_ai_sessions

import { ref, computed, watch } from 'vue';
import type { AiTraceStep } from '../lib/ai/types';

export interface AiChatMessage {
  id: number;
  role: 'user' | 'assistant' | 'trace' | 'ctx';
  text: string;
  /** role=trace 时的执行步骤卡片 */
  steps?: AiTraceStep[];
  /** 流式输出中：渲染打字光标，完成后置 false */
  streaming?: boolean;
  /** 中间轮过渡话（模型边说边做）：仅展示用，构建 LLM 历史时过滤 */
  transient?: boolean;
  ts: number;
}

export interface AiSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AiChatMessage[];
}

const STORAGE_KEY = 'kisama_ai_sessions';
const MAX_SESSIONS = 30;
const MAX_MESSAGES = 200; // 单会话消息上限，超出丢弃最旧

const sessions = ref<AiSession[]>([]);
const activeId = ref<string>('');

let nextMsgId = 1;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function saveNow() {
  try {
    // 空会话不保留：用户点过 ✚ 但没发消息的"新会话"不该在历史里留空壳
    const kept = sessions.value.filter((s) => !isEmptySession(s));
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessions: kept, activeId: activeId.value }));
  } catch { /* 存储满等异常静默 */ }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

// 页面卸载/切后台时强制落盘，避免丢最后一轮会话
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', saveNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveNow();
    }
  });
}

// 模块顶层一次加载（与 useNodes 同款）
try {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.sessions)) sessions.value = parsed.sessions.filter((s: AiSession) => !isEmptySession(s)).slice(0, MAX_SESSIONS);
    if (typeof parsed.activeId === 'string') activeId.value = parsed.activeId;
  }
  const maxId = sessions.value.flatMap(s => s.messages).reduce((m, x) => Math.max(m, x.id), 0);
  nextMsgId = maxId + 1;
} catch { /* 损坏数据按空处理 */ }
if (!sessions.value.some(s => s.id === activeId.value)) {
  activeId.value = sessions.value[0]?.id || '';
}

// activeId 任何变更（下拉直绑 / 代码切换 / 删除兜底）后，清理遗落的空会话——
// 只有"当前活动的空会话"有待输入价值，切走即无意义；UI 的 @change 直绑 activeId 不经过
// switchSession，所以清理必须挂在 watch 上而非 switchSession 内
watch(activeId, () => {
  if (sessions.value.some((s) => s.id !== activeId.value && isEmptySession(s))) {
    sessions.value = sessions.value.filter((s) => s.id === activeId.value || !isEmptySession(s));
    scheduleSave();
  }
});

function genSessionId(): string {
  return `ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 空会话判定：无任何消息且未产生标题（title 只在首条用户消息时生成）——这类会话不落盘 */
function isEmptySession(s: AiSession): boolean {
  return s.messages.length === 0 && (!s.title || s.title === '新会话');
}

export function useAiSessions() {
  const activeSession = computed(() => sessions.value.find(s => s.id === activeId.value) || null);

  const newSession = (): AiSession => {
    // 当前已是未使用的空会话则直接复用，防止连点 ✚ 攒出一串"新会话"空壳
    const cur = activeSession.value;
    if (cur && isEmptySession(cur)) return cur;
    const s: AiSession = { id: genSessionId(), title: '新会话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    sessions.value = [s, ...sessions.value].slice(0, MAX_SESSIONS);
    activeId.value = s.id;
    scheduleSave();
    return s;
  };

  const switchSession = (id: string) => {
    activeId.value = id;
    scheduleSave();
  };

  const deleteSession = (id: string) => {
    sessions.value = sessions.value.filter(s => s.id !== id);
    if (activeId.value === id) activeId.value = sessions.value[0]?.id || '';
    scheduleSave();
  };

  /** 追加消息（无活动会话时自动新建），返回带 id 的完整消息 */
  const appendMessage = (msg: Omit<AiChatMessage, 'id' | 'ts'>): AiChatMessage => {
    let session = activeSession.value;
    if (!session) session = newSession();
    const full: AiChatMessage = { id: nextMsgId++, ts: Date.now(), ...msg };
    session.messages = [...session.messages, full].slice(-MAX_MESSAGES);
    session.updatedAt = Date.now();
    // 首条用户消息生成会话标题
    if (msg.role === 'user' && (session.title === '新会话' || !session.title)) {
      session.title = msg.text.trim().slice(0, 20) || '新会话';
    }
    scheduleSave();
    return full;
  };

  /** 更新消息（trace 步骤实时回写用） */
  const updateMessage = (msgId: number, patch: Partial<AiChatMessage>) => {
    const session = activeSession.value;
    if (!session) return;
    const idx = session.messages.findIndex(m => m.id === msgId);
    if (idx === -1) return;
    session.messages[idx] = { ...session.messages[idx], ...patch };
    scheduleSave();
  };

  /** 移除消息（流式过渡话为空白时清理空泡用） */
  const removeMessage = (msgId: number) => {
    const session = activeSession.value;
    if (!session) return;
    const idx = session.messages.findIndex(m => m.id === msgId);
    if (idx === -1) return;
    session.messages.splice(idx, 1);
    scheduleSave();
  };

  return {
    sessions,
    activeId,
    activeSession,
    newSession,
    switchSession,
    deleteSession,
    appendMessage,
    updateMessage,
    removeMessage,
  };
}
