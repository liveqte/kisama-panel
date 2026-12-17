<!-- src/components/AiAssistant.vue
  AI 助手悬浮面板：
  - 悬浮不阻挡：外层 pointer-events:none、面板本体 auto，无遮罩、不虚化主页背景，主页照常交互
  - z-index 走 --z-ai（高于确认框），AI 操作模态内表单时面板依然可见可点
  - 收起气泡 / 展开面板共用同一位置锚点（panelPos），任一侧拖动后收起/展开位置保持一致，落盘持久化
  - 两段式智能体：第 1 轮出计划自动执行（trace 卡实时打勾 + 元素高亮），失败/需验收回传结果走第 2 轮修复
-->
<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue';
import DialogModal from './DialogModal.vue';
import { useAiSessions } from '../composables/useAiSessions';
import { loadAiConfig, saveAiConfig, type AiConfig, type AiAction, type AiActionResult } from '../lib/ai/types';
import { buildSystemPrompt } from '../lib/ai/registry';
import { buildSnapshot, layoutConflictDigest } from '../lib/ai/snapshot';
import {
  executePlan, abortExecution, wasAborted, resetAbortFlag, describeAction, normalizeAction, executeToolCall,
  setCustomAssetReadGate, clearCustomAssetReadGate,
} from '../lib/ai/executor';
import {
  chat, chatStream, probeToolsSupport, readCachedToolsSupport, extractPlan,
  type AiChatMessage as LlmMessage, type AiToolCall,
} from '../lib/ai/llm';
import { AI_TOOLS, describeTool, MUTATION_TOOLS, CONTENT_READ_TOOLS, observCap, ASSET_PROBE_TOOL, toolTimeoutMs } from '../lib/ai/tools';
import { recordLesson, retrieveLessons, extractTags, ensureSeedLessons, loadLessons } from '../lib/ai/lessons';
import { useConfirm } from '../composables/useConfirm';
import { useToast } from '../composables/useToast';

const { showToast } = useToast();
const { confirmDialog } = useConfirm();
const {
  sessions, activeId, activeSession,
  newSession, deleteSession, appendMessage, updateMessage, removeMessage,
} = useAiSessions();

const expanded = ref(false);
const busy = ref(false);       // 模型请求中
const executing = ref(false);  // 动作执行中
const inputText = ref('');
const streamingMsgId = ref(0); // 流式输出中的消息 id（思考中占位与之互斥）

/** 删除当前选中会话（执行中禁用——trace 消息还在写，删了会错乱）；删空后自动补一个新会话 */
const onDeleteSession = async () => {
  const cur = activeSession.value;
  if (!cur) return;
  if (!(await confirmDialog({
    title: '删除会话',
    message: `确定删除会话「${cur.title}」及其 ${cur.messages.length} 条消息吗？删除后无法恢复。`,
    danger: true,
  }))) return;
  deleteSession(cur.id);
  if (!sessions.value.length) newSession();
};
const msgsEl = ref<HTMLElement | null>(null);
let abortCtrl: AbortController | null = null;

/** 多轮执行上限：FAIL 自纠 / 验收回传 / 正式收尾的总轮数（含第 1 轮规划） */
const MAX_ROUNDS = 10;

/** 回传观察的截断策略：API 动作与工具层同规则（observCap 按工具类别定档），
 *  内容型 API（getCustomScript/getCustomStyle）必须回传全文——其余动作观察截短防上下文膨胀。
 *  实测教训：脚本被截到 300 字符时模型永远看不到后半段，会反复重读同一内容
 *  直至轮次耗尽并谎报"未找到"。 */
function observedForReport(action: AiAction, observed: string): string {
  const cap = action.type === 'api' ? observCap(action.name) : 300;
  return observed.length > cap
    ? `${observed.slice(0, cap)}\n…[已截断，共 ${observed.length} 字符${action.type === 'api' && CONTENT_READ_TOOLS.has(action.name) ? '，剩余部分用 editCustomStyle/editCustomScript 的 search/searchStart 局部定位' : ''}]…`
    : observed;
}

/** 用户消息里的修改意图关键词：配合"全程零写入"判定，防止模型没做任何修改就宣称完成 */
const MUTATION_INTENT = /删除|移除|去掉|关掉|关闭|换成|改成|改为|换上|注入|添加|加上|修改|清理|清空|隐藏|停止|卸载|删掉|拿掉|去除|切换|新增|插入|写入|装|来个|加|冻结|恢复|还原|上架|下架/;

/** probe-first 全文读取闸门只服务于删除/清理任务，新增或换肤不得被误判为资产删除。 */
const ASSET_REMOVAL_INTENT = /删除|移除|去掉|关掉|关闭|清理|清空|隐藏|停止|卸载|删掉|拿掉|去除/;

interface CustomAssetTask {
  query: string;
  aliases: string[];
}

/** 识别“修改自定义资产”的任务，并提取轻量探针需要的目标词。普通节点/查询任务不启用闸门。 */
function detectCustomAssetTask(text: string): CustomAssetTask | null {
  if (!ASSET_REMOVAL_INTENT.test(text)) return null;
  const groups: Array<{ keys: string[]; query: string; aliases: string[] }> = [
    { keys: ['雪花', 'snow'], query: '雪花', aliases: ['snow', 'snowflake', 'snow-canvas'] },
    { keys: ['音乐', '播放器', 'music', 'audio', 'aplayer'], query: '音乐播放器', aliases: ['music-player', 'aplayer', 'audio', 'soundhelix'] },
    { keys: ['鼠标', '点击', '涟漪', 'cursor', 'ripple'], query: '鼠标特效', aliases: ['clickEffect', 'ripple', 'cursor', 'pointer'] },
    { keys: ['动画', 'animation'], query: '动画', aliases: ['animation', 'keyframes', 'transition'] },
    { keys: ['特效', '效果', '挂件', '组件', '插件'], query: '自定义组件', aliases: [] },
  ];
  const lower = text.toLocaleLowerCase();
  const hit = groups.find(g => g.keys.some(k => lower.includes(k.toLocaleLowerCase())));
  if (!hit) return null;
  // 必须明确指向自定义资产，避免“删除节点/关闭弹窗”等普通 UI 任务被拦截。
  const assetWords = /脚本|样式|特效|组件|挂件|播放器|动画|效果|插件|自定义|snow|music|audio|aplayer|cursor|ripple/i;
  if (!assetWords.test(text)) return null;
  return { query: hit.query, aliases: hit.aliases };
}

/** 第 2 轮及以后每一轮的收敛指令：防重复动作、引导正式收尾 */
function nextRoundPrompt(round: number): string {
  return `请验收上一轮结果并尽快收敛：
- 若存在 FAIL 且能用 ≤3 步修复：输出修复计划，最后一步用 {"type":"answer","text":"给用户的结论"} 正式答复
- 若全部成功但任务还需要正式答复/验收：plan 输出 []，直接在 say 里给出完整结论
- 若快照显示"布局冲突:⚠️…"且本次任务是布局/样式修正类：先 read 目标元素与被遮挡控件拿 rect/offsetParent，再按几何重写覆盖规则（恢复元素的原始视口位置，禁止在祖先内部挪位）；冲突与任务无关则忽略，按实际进度收尾
- 若 FAIL 无法再修复：plan 输出 []，say 如实说明失败原因与后续建议，禁止声称成功
- 若全部成功且无布局冲突：plan 输出 []，say 简短总结
- ⚠️ 禁止重复执行上一轮已成功的动作、禁止重复读取已读过的内容（样式原文/几何数据等）；read 目标报"元素不存在或不可见"即确认该元素已消失，直接据此收尾，不要反复 read 同一目标
- getCustomScript/getCustomStyle 的观察里就是全文（若带「已截断」标记才需要改用 editCustom 的 search 局部定位），不要因为内容长就重读；但**写入动作（editCustom/setCustom）执行后必须重新读取目标存储确认结果**——此时内容已变化，不算重复读取
- 这是第 ${round + 1} 轮（最多 ${MAX_ROUNDS} 轮），请收敛到 plan:[] 或 answer 收尾`;
}

const working = computed(() => busy.value || executing.value);
const canSend = computed(() => !!inputText.value.trim() && !working.value);

// ---- 面板位置（标题栏可拖动，落盘） ----
const DEFAULT_POS = { top: 88, right: 16 };
// 面板与气泡的几何常量：与下方 scoped 样式中的 .ai-panel / .ai-fab 尺寸保持一致
const PANEL_WIDTH = 384;
const FAB_SIZE = 52;
const VIEW_MARGIN = 8;   // 面板贴边最小留白
const panelPos = reactive<{ top: number; right: number }>(
  (() => {
    try {
      const raw = localStorage.getItem('kisama_ai_panel_pos');
      if (raw) { const p = JSON.parse(raw); if (typeof p.top === 'number' && typeof p.right === 'number') return p; }
    } catch { /* 忽略脏数据 */ }
    return { ...DEFAULT_POS };
  })()
);
const panelStyle = computed(() => {
  const top = `${panelPos.top}px`;
  // 面板默认右缘对齐气泡右缘、向左展开；当锚点贴近左侧、左侧放不下整块面板时，
  // 切换为左缘对齐气泡左缘、向右展开，保证面板始终完整落在视口内
  const panelLeftIfExpandLeft = window.innerWidth - panelPos.right - PANEL_WIDTH;
  if (panelLeftIfExpandLeft >= VIEW_MARGIN) {
    return { top, right: `${panelPos.right}px` };
  }
  const anchorLeft = window.innerWidth - panelPos.right - FAB_SIZE;
  const left = Math.max(VIEW_MARGIN, Math.min(anchorLeft, window.innerWidth - PANEL_WIDTH - VIEW_MARGIN));
  return { top, left: `${left}px` };
});

function clamp(v: number, min: number, max: number) { return Math.min(Math.max(v, min), max); }

/** 拖动中发生 ≥4px 位移 → 视为拖动而非点击，吞掉随后的 click，避免拖完误展开 */
let dragMoved = false;

function startDrag(e: PointerEvent) {
  const startX = e.clientX, startY = e.clientY;
  const startTop = panelPos.top, startRight = panelPos.right;
  dragMoved = false;
  const onMove = (ev: PointerEvent) => {
    if (!dragMoved && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) dragMoved = true;
    panelPos.top = clamp(startTop + (ev.clientY - startY), 8, window.innerHeight - 90);
    panelPos.right = clamp(startRight - (ev.clientX - startX), 8, window.innerWidth - 140);
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    try { localStorage.setItem('kisama_ai_panel_pos', JSON.stringify(panelPos)); } catch { /* 忽略 */ }
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

/** 气泡点击：真正点击才展开，拖动后的 click 直接吞掉 */
function onFabClick() {
  if (dragMoved) { dragMoved = false; return; }
  expand();
}

// 📱 旋屏/窗口缩放后把面板锚点 clamp 回视口内（panelStyle 依赖的 innerWidth 非响应式，需主动收敛）
const onViewportResize = () => {
  panelPos.top = clamp(panelPos.top, 8, Math.max(window.innerHeight - 90, 8));
  panelPos.right = clamp(panelPos.right, 8, Math.max(window.innerWidth - 140, 8));
};
onMounted(() => window.addEventListener('resize', onViewportResize));
onUnmounted(() => window.removeEventListener('resize', onViewportResize));

// ---- 滚动跟随 ----
// 💡 以「末条消息对象引用」为信号（默认浅比较）：追加消息与 trace 步骤实时回写
//    都会替换末条消息对象，足以触发跟随；deep:true 则会整棵遍历会话树
//    （含每条 trace 的大段 observed 文本），AI 执行期每步回写都全量深比较
watch(
  () => activeSession.value?.messages[activeSession.value.messages.length - 1],
  async () => {
    await nextTick();
    const s = activeSession.value;
    if (s && msgsEl.value) msgsEl.value.scrollTop = msgsEl.value.scrollHeight;
  }
);

function expand() {
  // 未配置 → 先引导配置
  if (!loadAiConfig()) { openConfig(); return; }
  if (!activeSession.value) newSession();
  expanded.value = true;
}

function stopAll() {
  abortExecution();
  abortCtrl?.abort();
}

// ---- LLM 上下文组装：仅 user/assistant 消息，最近 8 条，截断防膨胀 ----
// transient（流式中间轮的过渡话）仅作展示，不进历史，与旧版"中间 content 不入上下文"语义一致
function historyForLlm(): LlmMessage[] {
  const msgs = (activeSession.value?.messages || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && !m.transient)
    .slice(-8);
  return msgs.map(m => ({ role: m.role as 'user' | 'assistant', content: m.text.slice(0, 500) }));
}

// ==================== 工具调用协议（函数调用模式 = 默认） ====================

/** 工具调用结果观察的截断策略：内容读取/清单批量类全文回传（12000），其余 300。
 *  截断提示按工具类别区分——内容类指向 editCustom* 局部定位，其余只报告事实。 */
function observedForTool(name: string, observed: string): string {
  const cap = observCap(name);
  if (observed.length <= cap) return observed;
  const hint = CONTENT_READ_TOOLS.has(name)
    ? `\n…[已截断，共 ${observed.length} 字符，可用 editCustomStyle/editCustomScript 的 search/searchStart 局部定位]…`
    : `\n…[已截断，共 ${observed.length} 字符，仅展示前 ${cap} 字符]…`;
  return observed.slice(0, cap) + hint;
}

/** trace 卡片：一个工具调用 = 一个步骤 */
function traceFromToolCall(toolName: string, args: Record<string, any>): string {
  return `🛠️ ${describeTool(toolName, args)}`;
}

/** 仅在删除/清理自定义资产任务中启用，避免普通节点删除/查询被资产闸门误伤。 */
function assetTaskConclusion(text: string, result: AiActionResult): string {
  const meta = result.meta || {};
  const query = String(meta.query || detectCustomAssetTask(text)?.query || '目标');
  return result.observed || `未发现「${query}」在自定义脚本、样式或安全 DOM 标识中出现，未读取全文，也未执行修改。`;
}

interface ToolRunRecord {
  toolName: string;
  args: Record<string, any>;
  result: AiActionResult;
}

/** 解析工具参数 JSON（容错：模型偶发非严格 JSON/多余围栏） */
function parseToolArgs(raw: string): Record<string, any> {
  let text = (raw || '{}').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try {
        const v = JSON.parse(text.slice(s, e + 1));
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
      } catch { /* 落空则返回空 */ }
    }
    return {};
  }
}

/** 工具调用的执行 + 超时 + 停止控制（执行单个工具，返回结果） */
async function executeSingleTool(toolName: string, rawArgs: string): Promise<AiActionResult> {
  const args = parseToolArgs(rawArgs);
  const label = traceFromToolCall(toolName, args);
  const timeout = Math.min(toolTimeoutMs(toolName), 180_000);
  try {
    return await withTimeoutLocal(executeToolCall(toolName, args), timeout, label);
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function withTimeoutLocal<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`动作超时(${Math.round(ms / 1000)}s): ${label}`)), ms)
    ),
  ]);
}

/** trace 步骤回写：从会话最新状态取 steps，避免闭包持有过期副本覆盖前序步骤结果 */
function patchTraceStep(traceId: number, i: number, r: { ok: boolean; error?: string; observed?: string }) {
  const msg = activeSession.value?.messages.find(m => m.id === traceId);
  if (!msg?.steps || !msg.steps[i]) return;
  const steps = msg.steps.map((st, idx) =>
    idx === i ? { ...st, ok: r.ok, error: r.error, observed: r.observed } : st
  );
  updateMessage(traceId, { steps });
}

/** chat + 计划解析（COMPAT 兼容模式专用：不支持 tools 的模型走 JSON 计划协议） */
async function askPlan(messages: LlmMessage[], signal: AbortSignal) {
  let msgs = messages;
  for (let i = 0; ; i++) {
    const resp = await chat(msgs, signal);
    const content = resp.content || '';
    try {
      return extractPlan(content);
    } catch (e: any) {
      if (i >= 2 || signal.aborted) throw e;
      const truncated = !/\}\s*$/.test(content.trim());
      msgs = [...msgs,
        { role: 'assistant', content: content.slice(0, 300) },
        { role: 'user', content: truncated
          ? `你的上一次输出在中途被截断（JSON 不完整）。请压缩体积后重新只输出一个完整 JSON 对象：代码去掉空行与冗余注释、压缩写法；单个 code 若仍超过约 1500 字符，则拆成多条 setCustomScript（merge:true）分步注入，每条 code 控制在 1500 字符内。`
          : `你的输出无法解析为合法 JSON（${String(e?.message || e).slice(0, 100)}）。请重新只输出一个严格合法的 JSON 对象：字符串值内不得出现未转义的英文双引号（改用中文引号「」），换行写成 \\n，内容保持简短。` },
      ];
    }
  }
}

// ==================== 兼容模式（COMPAT：不支持 tools 的模型走 JSON 计划协议） ====================
// 仅保运行不迭代：保留旧的多轮循环、needVerify/answer/同形收敛等启发式，确保功能不退化。

function histByRole(s: { role: string; text: string; say?: string }): LlmMessage {
  return { role: s.role as 'user' | 'assistant', content: s.text || s.say || '' };
}

async function sendCompat(text: string, signal: AbortSignal): Promise<void> {
  const READONLY_APIS = ['getNodeList', 'listNodes', 'listProxies', 'inspectCustomAssets', 'getCustomStyle', 'getCustomScript'];
  const seen: { say: string; plan: any[]; needVerify?: boolean }[] = [];
  let plan = await askPlan(
    [{ role: 'system', content: buildSystemPrompt(text) }, ...historyForLlm(), { role: 'user', content: `${text}\n\n${buildSnapshot()}` }],
    signal
  );
  seen.push(plan);
  let results: AiActionResult[] = [];
  let lastFailSig = '';
  let repeatFailCount = 0;
  let lastEvidenceSig = '';
  let sameEvidenceCount = 0;
  let anyMutationExecuted = false;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (!plan.plan.length) break;
    plan.plan = plan.plan.map(normalizeAction);
    const trace = appendMessage({ role: 'trace', text: '', steps: plan.plan.map(a => ({ label: describeAction(a), ok: null })) });
    executing.value = true;
    try {
      results = await executePlan(plan.plan, (i, r) => { patchTraceStep(trace.id, i, r); });
    } finally {
      executing.value = false;
    }
    if (wasAborted()) { appendMessage({ role: 'assistant', text: '⏹ 已停止' }); return; }
    const probeIdx = plan.plan.findIndex(a => a.type === 'api' && a.name === ASSET_PROBE_TOOL);
    const probeResult = probeIdx >= 0 ? results[probeIdx] : undefined;
    if (probeResult?.ok && probeResult.meta?.assetProbe === true && probeResult.meta?.matched === false) {
      appendMessage({ role: 'assistant', text: assetTaskConclusion(text, probeResult) });
      return;
    }
    const answer = [...plan.plan].reverse().find(a => a.type === 'answer') as { text: string } | undefined;
    if (answer?.text) appendMessage({ role: 'assistant', text: answer.text });

    const allOk = results.every(r => r.ok) && results.length === plan.plan.length;
    const hasMutation = plan.plan.some(a => a.type !== 'answer' && !['read', 'wait'].includes(a.type)
      && !(a.type === 'api' && READONLY_APIS.includes(a.name)));
    if (hasMutation) anyMutationExecuted = true;
    const endsWithAnswer = plan.plan[plan.plan.length - 1]?.type === 'answer';
    const firstFailIdx = results.findIndex(r => !r.ok);
    const firstFailSig = firstFailIdx !== -1
      ? `${describeAction(plan.plan[firstFailIdx])}|${(results[firstFailIdx].error || '').slice(0, 80)}` : '';
    if (firstFailSig && firstFailSig === lastFailSig) repeatFailCount++; else { lastFailSig = firstFailSig; repeatFailCount = firstFailSig ? 1 : 0; }
    if (repeatFailCount >= 2) {
      appendMessage({ role: 'assistant', text: `⚠️ 连续两轮出现相同失败（${firstFailSig.slice(0, 90)}），提前收敛不再重试。详细结果见上方执行卡片` });
      break;
    }
    const evidenceSig = results.map((r) => {
      const meta = r.meta || {};
      if (meta.assetProbe === true) {
        return `probe:${String(meta.query || '')}:${String(meta.matched)}:${String(meta.scriptHits || 0)}:${String(meta.styleHits || 0)}:${String(meta.domHits || 0)}`;
      }
      return `${r.ok ? 'ok' : 'fail'}:${r.error || ''}:${(r.observed || '').slice(0, 180)}`;
    }).join('|');
    if (evidenceSig && evidenceSig === lastEvidenceSig && !hasMutation) sameEvidenceCount++;
    else { lastEvidenceSig = evidenceSig; sameEvidenceCount = evidenceSig ? 1 : 0; }
    if (sameEvidenceCount >= 3) {
      appendMessage({ role: 'assistant', text: '⏹ AI 已连续 3 轮获得相同证据且无写入，循环无进展，提前停止不再重试。详细结果见上方执行卡片' });
      break;
    }
    const needMore = !allOk || (plan.needVerify && !endsWithAnswer);
    if (!needMore) {
      if (allOk && !endsWithAnswer) {
        const lastObserved = [...results].reverse().find((r) => r.ok && r.observed)?.observed;
        appendMessage({ role: 'assistant', text: `✅ 任务完成（${results.filter(r => r.ok).length}/${results.length} 步成功）` + (lastObserved ? `｜${lastObserved.slice(0, 260)}` : '') });
      }
      break;
    }
    if (round === MAX_ROUNDS) {
      appendMessage({ role: 'assistant', text: `🔧 已执行 ${MAX_ROUNDS} 轮，详细结果见上方执行卡片` });
      break;
    }
    // 教训提取：失败工具 → 入库
    const firstFail = results.findIndex(r => !r.ok);
    if (firstFail !== -1) {
      const failedAction = normalizeAction(plan.plan[firstFail]);
      recordLesson({
        tags: extractTags(text),
        fail: `${describeAction(failedAction)}：${(results[firstFail].error || '').slice(0, 120)}`,
        fix: '模型将在下一轮自纠，观察后续工具结果',
        ok: false,
      });
    }
    appendMessage({ role: 'ctx', text: '' });
    const report = results.map((r, i) =>
      `${i + 1}. [${r.ok ? 'OK' : 'FAIL'}] ${describeAction(normalizeAction(plan.plan[i]))}`
      + (r.error ? ` | 错误: ${r.error}` : '')
      + (r.observed ? ` | 观察: ${observedForReport(normalizeAction(plan.plan[i]), r.observed)}` : '')
    ).join('\n') || '(计划为空)';
    busy.value = true;
    // 💡 同一条消息里复用一次快照：414/416 原各做一次全量 DOM 扫描（COMPAT 模式每轮双倍开销）
    const snapshot = buildSnapshot();
    plan = await askPlan(
      [
        { role: 'system', content: buildSystemPrompt(text) },
        ...historyForLlm(),
        { role: 'user', content: `${text}\n\n${snapshot}` },
        ...seen.slice(-2).map(s => ({ role: 'assistant' as const, content: JSON.stringify(s) })),
        { role: 'user', content: `第 ${round} 轮计划的执行结果：\n${report}\n\n当前最新状态：\n${snapshot}\n\n${nextRoundPrompt(round)}` },
      ],
      signal
    );
    busy.value = false;
    if (plan.say) appendMessage({ role: 'assistant', text: plan.say });
    seen.push({ say: plan.say, plan: plan.plan, needVerify: plan.needVerify });
  }
}

// ==================== 主入口：双协议分发 ====================

async function send() {
  const text = inputText.value.trim();
  if (!text || working.value) return;
  if (!loadAiConfig()) { openConfig(); return; }

  // 🔒 用户粘贴私钥防护：疑似密钥内容先确认再发
  if (/-----BEGIN [A-Z ]*|-----END [A-Z ]*KEY-----|(?:[A-Za-z0-9+/]{300,})/.test(text)) {
    const ok = await confirmDialog({
      title: '检测到疑似密钥内容',
      message: '消息中包含疑似私钥 / 长密文，发送后将进入 AI 服务的上下文（对方可见）。\n更安全的做法：把密钥直接粘贴进对应表单，让 AI 完成其余步骤。\n仍要发送吗？',
      danger: true,
    });
    if (!ok) return;
  }

  inputText.value = '';
  if (!activeSession.value) newSession();
  appendMessage({ role: 'user', text });
  ensureSeedLessons();
  // 先占 busy 关掉并发窗口：否则协议探测期间 working=false，连发第二条会覆盖 abortCtrl，
  // 先结束的任务在 finally 置 null 后，仍在跑的任务取 abortCtrl.signal 就是 null.signal 崩溃
  busy.value = true;
  abortCtrl = new AbortController();
  // 快照到局部变量：stopAll 后 finally 会置 abortCtrl=null，中途取 abortCtrl.signal 会读到 null 崩溃
  const taskAbortCtrl = abortCtrl;
  const assetTask = detectCustomAssetTask(text);
  setCustomAssetReadGate(assetTask);

  try {
    // 协议探测也属于本次任务，所有协议和提前返回统一在 finally 清理读取闸门。
    const cfg = loadAiConfig()!;
    protocolMode.value = 'checking';
    const toolsMode = await probeToolsSupport({ baseURL: cfg.baseURL, model: cfg.model, apiKey: cfg.apiKey, requestMode: cfg.requestMode }, taskAbortCtrl.signal);
    protocolMode.value = toolsMode ? 'tools' : 'compat';
    if (!toolsMode) {
      await sendCompat(text, taskAbortCtrl.signal);
      return;
    }

  const sys = buildSystemPrompt(text);
  const history = historyForLlm();
  let messages: LlmMessage[] = [
    { role: 'system', content: sys },
    ...history,
    { role: 'user', content: `${text}\n\n${buildSnapshot()}` },
  ];

  let finalContent: string | null = null;
  let outstanding: AiToolCall[] = [];
  const allRuns: ToolRunRecord[] = [];
  let anyMutationExecuted = false;
  let lastToolSig = '';
  let sameToolCount = 0;
  let assetReadStreak = 0;
  let lastAssetEvidence = '';
  let round = 1;
  const MAX_TOOL_TURNS = 15;

  // ---- 流式 live 消息：模型每轮的增量文本实时上屏（含"边说边做"的过渡话） ----
  // 消息本体即 streamingMsgId（与思考中占位互斥）；节流 60ms 回写，防 delta 风暴触发过频渲染
  let liveText = '';
  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  const flushLive = () => {
    liveTimer = null;
    if (streamingMsgId.value) updateMessage(streamingMsgId.value, { text: liveText });
  };
  /** 定稿当前流式消息：清节流定时器、去光标；final=true 时摘掉 transient 使其作为正式答复进 LLM 历史；
   *  过渡话为空白（模型没说话就去调工具）时直接移除空泡 */
  const finalizeLive = (final = false) => {
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
    const id = streamingMsgId.value;
    if (!id) return;
    streamingMsgId.value = 0;
    if (!final && !liveText.trim()) { removeMessage(id); return; }
    updateMessage(id, { text: liveText, streaming: false, ...(final ? { transient: false } : {}) });
  };

  try {
    resetAbortFlag();
    while (round <= MAX_TOOL_TURNS) {
      busy.value = true;
      liveText = '';
      const resp = await chatStream(messages, taskAbortCtrl.signal, {
        tools: AI_TOOLS,
        onDelta: (full) => {
          liveText = full;
          if (!streamingMsgId.value) {
            streamingMsgId.value = appendMessage({ role: 'assistant', text: full, streaming: true, transient: true }).id;
          } else if (!liveTimer) {
            liveTimer = setTimeout(flushLive, 60);
          }
        },
      });
      busy.value = false;
      if (wasAborted()) { finalizeLive(); appendMessage({ role: 'assistant', text: '⏹ 已停止' }); return; }
      if (resp.content) finalContent = resp.content;

      // ===== 工具调用：逐条执行，trace 卡片实时打勾 =====
      if (resp.toolCalls?.length) {
        finalizeLive(); // 过渡话定稿（保持 transient：仅展示，不进 LLM 历史）
        outstanding = resp.toolCalls;
        const records: ToolRunRecord[] = [];
        const steps = resp.toolCalls.map(tc => ({ label: '', ok: null as boolean | null }));
        const trace = appendMessage({ role: 'trace', text: '', steps: steps.map((s, i) => ({ ...s, label: describeTool(resp.toolCalls[i].name, parseToolArgs(resp.toolCalls[i].args)) })) });

        for (let i = 0; i < resp.toolCalls.length; i++) {
          const tc = resp.toolCalls[i];
          if (wasAborted()) { patchTraceStep(trace.id, i, { ok: false, error: '已被用户停止' }); break; }
          executing.value = true;
          const result = await executeSingleTool(tc.name, tc.args);
          executing.value = false;
          patchTraceStep(trace.id, i, {
            ok: result.ok,
            error: result.error,
            observed: result.ok ? observedForTool(tc.name, result.observed || '') : undefined,
          });
          records.push({ toolName: tc.name, args: parseToolArgs(tc.args), result });
          if (MUTATION_TOOLS.has(tc.name)) anyMutationExecuted = true;
          const isProbeMiss = tc.name === ASSET_PROBE_TOOL && result.ok
            && result.meta?.assetProbe === true && result.meta?.matched === false;
          // 合法 miss 已足以机械收尾。即使模型在同一批次还排了全文读取/编辑，也不得继续执行。
          if (isProbeMiss || !result.ok) break;
        }
        allRuns.push(...records);

        const probeMiss = records.find(r => r.toolName === ASSET_PROBE_TOOL && r.result.ok
          && r.result.meta?.assetProbe === true && r.result.meta?.matched === false);
        if (probeMiss) {
          appendMessage({ role: 'assistant', text: assetTaskConclusion(text, probeMiss.result) });
          recordLessonsFromRuns(text, allRuns);
          return;
        }

        // ⏹ 证据收敛：跨工具调用只要连续得到相同证据且无写入，也应停止空转。
        const toolSig = records.map(r => {
          const meta = r.result.meta || {};
          if (meta.assetProbe === true) {
            return `probe:${String(meta.query || '')}:${String(meta.matched)}:${String(meta.scriptHits || 0)}:${String(meta.styleHits || 0)}:${String(meta.domHits || 0)}`;
          }
          return `${r.result.ok ? 'ok' : 'fail'}:${r.result.error || ''}:${(r.result.observed || '').slice(0, 180)}`;
        }).join('|');
        const hasMutationThisTurn = records.some(r => MUTATION_TOOLS.has(r.toolName));
        if (toolSig && toolSig === lastToolSig) sameToolCount++; else { lastToolSig = toolSig; sameToolCount = toolSig ? 1 : 0; }
        if (sameToolCount >= 3 && !hasMutationThisTurn) {
          // 若最后是只读查询（getNodeList/listProxies 等），已有数据在观察里——把结果机械补成答复，不再空转
          const lastOkObserved = [...records].reverse().find(r => r.result.ok && r.result.observed)?.result.observed;
          appendMessage({ role: 'assistant', text: `⏹ AI 已连续 3 轮获得相同证据且无写入（${toolSig.slice(0, 80)}），循环无进展，提前停止。`
            + (lastOkObserved ? `\n\n📋 已获取的结果：\n${lastOkObserved.slice(0, 1200)}` : '') });
          break;
        }

        // 工具结果回传（role:tool），并附最新快照供模型判断
        const toolMsgs: LlmMessage[] = resp.toolCalls.map((tc, i) => {
          const rec = records[i];
          const body = rec
            ? `${rec.result.ok ? '✅ OK' : '❌ FAIL'}${rec.result.error ? `\n错误: ${rec.result.error}` : ''}${rec.result.observed ? `\n观察: ${observedForTool(tc.name, rec.result.observed)}` : ''}`
            : '❌ 该工具调用未被执行（前一工具失败/停止）';
          return { role: 'tool', tool_call_id: tc.id, content: body };
        });
        // 📌 收尾引导：查询类（已有答案）模型应自然收尾；修改类已完成也应写出结论
        const finishHint = MUTATION_INTENT.test(text)
          ? '\n[提示] 修改已完成且写后复查确认后，请直接输出给用户的最终结论（不要再调用工具）。'
          : '\n[提示] 若以上结果已能回答用户问题，请直接输出最终答复（不要再调用工具）；仅当确实还缺信息时才继续调用。';
        // ⏳ 轮次预算告警：临近上限时强提示收尾，防止验证类读取烧尽轮次导致任务无结论
        const remainTurns = MAX_TOOL_TURNS - round;
        const budgetHint = remainTurns <= 3
          ? `\n[⚠️ 轮次预算] 仅剩 ${remainTurns} 轮工具调用机会：请立即完成最后必要的修改并输出最终结论，禁止再做任何验证类读取。`
          : '';
        messages = [...messages,
          { role: 'assistant', content: null, tool_calls: resp.toolCalls.map(tc => ({ id: tc.id, type: 'function' as const, function: { name: tc.name, arguments: tc.args } })) },
          ...toolMsgs,
          { role: 'user', content: `[当前状态] ${buildSnapshot()}${finishHint}${budgetHint}` },
        ];
        round++;
        continue;
      }

      // ===== 无工具调用 = 自然收尾 =====
      // 🛡️ 修改意图 + 本轮/全程无写入 → 不直接放行，强制回传一轮要求执行写入（读后未改=任务未完成）
      const lastTurnHadMutation = allRuns.some(r => MUTATION_TOOLS.has(r.toolName));
      if (MUTATION_INTENT.test(text) && !lastTurnHadMutation && round <= MAX_TOOL_TURNS) {
        finalizeLive(); // 本轮过渡话保留展示，下一轮要求写入时另起新 live 消息
        messages = [...messages,
          { role: 'assistant', content: finalContent },
          { role: 'user', content: `任务要求修改（${text}），但你只读取了内容没有实际执行任何写入动作。请执行写入类工具完成修改（如 editCustomScript/editCustomStyle/setCustomScript/setCustomStyle/click/input/theme 等），修改完成后必须重新读取确认结果。若目标确实已不存在（内容里本就没有），请明确说明"目标不存在"而非声称完成。` },
        ];
        round++;
        continue;
      }

      const final = finalContent || '(模型未给出文本答复)';
      // 流式期间最终答复已实时上屏 → 定稿即可；未走流式（无增量）→ 按原样一次性入列
      if (streamingMsgId.value) finalizeLive(true);
      else appendMessage({ role: 'assistant', text: final });

      // 🛡️ 零写入防线：任务含修改意图但全程零写入 → 机械警告（读后未改已被上面拦截，这里兜底）
      if (MUTATION_INTENT.test(text) && !anyMutationExecuted) {
        appendMessage({ role: 'assistant', text: '⚠️ 本次任务包含修改意图（删除/更换/注入等），但整个执行过程未实际执行任何写入动作，「已完成」结论未经验证。请核对上方读取到的内容是否完整（getCustomScript/getCustomStyle 已回传全文）。' });
      }

      // ===== 经验记忆：把失败+修正轨迹入库 =====
      recordLessonsFromRuns(text, allRuns);

      // ===== judge 任务级自评 =====
      await judgeAndMaybeFix(text, allRuns, messages);
      return;
    }

    // 轮次用尽：附最后观察摘要，帮助用户判断"目标可能本就不存在"。
    // 仅自然耗尽（round 越界）才追加——证据收敛 break 提前退出时上一条收敛说明已足够，
    // 再补这条会误报"已执行 15 轮"（实测收敛时实际只跑了 3 轮）
    if (round > MAX_TOOL_TURNS) {
      const lastOkObserved = [...allRuns].reverse().find(r => r.result.ok && r.result.observed)?.result.observed;
      appendMessage({ role: 'assistant', text: `🔧 已执行 ${MAX_TOOL_TURNS} 轮工具调用，模型未输出最终答复（可能在反复读取/确认）。若任务目标是删除/修改某组件而脚本/样式中本来就没有它，请视作"目标不存在"已满足，或重新明确描述需求。`
        + (lastOkObserved ? `\n\n📋 最后一次成功读取：\n${lastOkObserved.slice(0, 800)}` : '') });
    }
    recordLessonsFromRuns(text, allRuns);
  } catch (e: any) {
    finalizeLive(); // 断流/中断：保留已生成的部分内容，去光标
    if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) {
      appendMessage({ role: 'assistant', text: '⏹ 已停止' });
    } else {
      appendMessage({ role: 'assistant', text: `❌ ${e?.message || '请求失败'}` });
    }
  } finally {
    busy.value = false;
    executing.value = false;
  }
  } catch (e: any) {
    if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) appendMessage({ role: 'assistant', text: '⏹ 已停止' });
    else appendMessage({ role: 'assistant', text: `❌ ${e?.message || '请求失败'}` });
  } finally {
    clearCustomAssetReadGate();
    busy.value = false;
    executing.value = false;
    abortCtrl = null;
  }
}

/** 从工具执行记录提取教训入库：首个 FAIL 工具 → recordLesson */
function recordLessonsFromRuns(text: string, runs: ToolRunRecord[]) {
  const firstFail = runs.find(r => !r.result.ok);
  if (!firstFail) return;
  recordLesson({
    tags: extractTags(text),
    fail: `${firstFail.toolName}：${(firstFail.result.error || '').slice(0, 120)}`,
    fix: '模型后续可能已自纠，可参考上方执行卡片中的后续成功工具',
    ok: false,
  });
}

/** judge 任务级自评：收尾后独立低成本调用，判定任务是否达成；未达成最多回传 1 轮修复 */
async function judgeAndMaybeFix(text: string, runs: ToolRunRecord[], messages: LlmMessage[]) {
  if (!runs.length) return;
  const mutations = runs.filter(r => MUTATION_TOOLS.has(r.toolName));
  const reads = runs.filter(r => r.toolName === 'getCustomScript' || r.toolName === 'getCustomStyle' || r.toolName === 'read');
  const summary = runs.slice(-6).map(r => `${r.toolName}(${JSON.stringify(r.args).slice(0, 60)})→${r.result.ok ? 'OK' : 'FAIL'}`).join(' | ');
  const postState = `${buildSnapshot()}\n脚本:${(localStorage.getItem('kisama_custom_script') || '').length}字符 样式:${(localStorage.getItem('kisama_custom_style') || '').length}字符`;
  const judgePrompt = `任务目标：${text}\n工具执行摘要：${summary}\n（写入 ${mutations.length} 次，读取 ${reads.length} 次）\n当前后状态：${postState}\n\n请严格判断任务目标是否达成（仅输出 JSON，勿解释）：{"done":true/false,"reason":"一句话依据"}。如目标含"删除/改成"，而后状态里目标关键词/元素仍存在，done 必须为 false。`;
  try {
    const resp = await chat(
      [
        { role: 'system', content: '你是任务验收评估员，只判断任务是否真达成，绝不因执行步骤多就放行。' },
        ...messages.slice(-6),
        { role: 'user', content: judgePrompt },
      ],
      undefined,
      { maxTokens: 300 }
    );
    let verdict: { done?: boolean; reason?: string } = {};
    try { verdict = JSON.parse(resp.content || '{}'); } catch {
      const s = resp.content?.indexOf('{');
      const e = resp.content?.lastIndexOf('}');
      if (s !== undefined && e !== undefined && s !== -1 && e > s) {
        try { verdict = JSON.parse(resp.content!.slice(s, e + 1)); } catch { /* 解析失败按通过处理 */ }
      }
    }
    if (verdict.done === false) {
      appendMessage({ role: 'assistant', text: `⚠️ 任务自评未达成：${verdict.reason || '目标仍未达成'}（可人工复核或重新描述需求）` });
    }
  } catch { /* judge 失败不阻断：确定性防线兜底 */ }
}

// ---- 配置弹窗 ----
const showConfig = ref(false);
const draft = reactive<AiConfig>({ baseURL: '', apiKey: '', model: '', requestMode: 'auto' });
/** 当前协议模式：tools=原生函数调用 / compat=JSON 计划 / checking=正在探测 / unknown=尚未探测 */
const protocolMode = ref<'tools' | 'compat' | 'checking' | 'unknown'>('unknown');

/** 用当前配置的探测缓存刷新展示状态；无缓存时显示"未检测"，避免把未探测误报成检测中 */
function refreshProtocolMode(cfg: AiConfig | null) {
  if (!cfg) { protocolMode.value = 'unknown'; return; }
  const cached = readCachedToolsSupport(cfg.baseURL, cfg.model);
  protocolMode.value = cached === null ? 'unknown' : cached ? 'tools' : 'compat';
}

function openConfig() {
  const cfg = loadAiConfig();
  if (cfg) Object.assign(draft, cfg);
  refreshProtocolMode(cfg);
  showConfig.value = true;
}

function saveConfig() {
  if (!draft.baseURL.trim() || !draft.model.trim()) {
    showToast('接口地址与模型名必填', 'error');
    return;
  }
  saveAiConfig({
    baseURL: draft.baseURL.trim(),
    apiKey: draft.apiKey.trim(),
    model: draft.model.trim(),
    requestMode: draft.requestMode,
  });
  refreshProtocolMode(loadAiConfig());
  showConfig.value = false;
  showToast('AI 助手配置已保存', 'success');
  if (!expanded.value) expand();
}
</script>

<template>
  <Teleport to="body">
    <!-- 悬浮层容器：pointer-events:none 是"不阻挡主页交互"的关键 -->
    <div id="kisama-ai-assistant" class="ai-layer">
      <!-- 收起态气泡：与展开面板共用同一位置锚点，可拖动，拖动后展开面板即在当前位置 -->
      <button
        v-if="!expanded"
        class="ai-fab"
        :class="{ working }"
        :style="panelStyle"
        title="AI 助手（拖动可移动）"
        @pointerdown.prevent="startDrag"
        @click="onFabClick"
      >
        🤖
        <span v-if="working" class="ai-fab-pulse"></span>
      </button>

      <!-- 展开态面板 -->
      <div v-else class="ai-panel" :style="panelStyle">
        <div class="ai-panel-header" title="拖动可移动面板" @pointerdown.prevent="startDrag">
          <span class="ai-title">🤖 AI 助手</span>
          <div class="ai-header-actions" @pointerdown.stop>
            <select
              v-if="sessions.length"
              class="ai-session-select"
              :value="activeId"
              title="切换会话"
              @change="activeId = ($event.target as HTMLSelectElement).value"
            >
              <option v-for="s in sessions" :key="s.id" :value="s.id">{{ s.title }}</option>
            </select>
            <button class="ai-icon-btn" title="新建会话" @click="newSession">✚</button>
            <button
              class="ai-icon-btn"
              title="删除当前会话"
              data-ai-id="ai-session-delete"
              :disabled="busy || executing || !activeSession"
              @click="onDeleteSession"
            >🗑</button>
            <button class="ai-icon-btn" title="AI 接口设置" @click="openConfig">⚙️</button>
            <button class="ai-icon-btn" title="收起（会话自动保留）" @click="expanded = false">—</button>
          </div>
        </div>

        <div ref="msgsEl" class="ai-messages">
          <template v-for="m in activeSession?.messages || []" :key="m.id">
            <div v-if="m.role === 'user'" class="ai-msg user">{{ m.text }}</div>
            <div v-else-if="m.role === 'assistant'" class="ai-msg assistant" :class="{ streaming: m.streaming }">{{ m.text }}</div>
            <div v-else-if="m.role === 'ctx'" class="ai-msg ctx">↩️ 执行结果已回传给 AI</div>
            <div v-else class="ai-trace">
              <div class="ai-trace-head">
                <span>🛠️ 执行计划</span>
                <button v-if="executing" class="ai-stop-btn" @click="stopAll">⏹ 停止</button>
              </div>
              <div
                v-for="(st, i) in m.steps"
                :key="i"
                class="ai-trace-step"
                :class="st.ok === true ? 'ok' : st.ok === false ? 'fail' : 'run'"
              >
                <span class="ai-trace-icon">{{ st.ok === true ? '✅' : st.ok === false ? '❌' : '⏳' }}</span>
                <span class="ai-trace-body">
                  <span class="ai-trace-label">{{ st.label }}</span>
                  <span v-if="st.error" class="ai-trace-err">{{ st.error }}</span>
                  <span v-else-if="st.observed" class="ai-trace-obs">{{ st.observed }}</span>
                </span>
              </div>
            </div>
          </template>
          <!-- 思考中占位仅在模型请求尚无增量输出时显示；首个 delta 到达后由流式消息接管 -->
          <div v-if="busy && !streamingMsgId" class="ai-msg assistant thinking">🧠 思考中…</div>
          <div v-if="!activeSession?.messages.length" class="ai-empty">
            试试：「添加3个探针节点」「清空通知」「换个紫色主题（深浅色都要）」「插入一个音乐播放器」
          </div>
        </div>

        <div class="ai-input-row">
          <textarea
            v-model="inputText"
            class="ai-input"
            rows="2"
            :disabled="working"
            placeholder="让 AI 帮你做重复或复杂的事…（Enter 发送，Shift+Enter 换行）"
            @keydown.enter.exact.prevent="send"
          ></textarea>
          <!-- 工作中变停止键：中断模型请求与动作执行（stopAll 同时 abort LLM 请求和执行循环） -->
          <button
            class="ai-send"
            :class="{ stopping: working }"
            :disabled="!canSend && !working"
            :title="working ? '停止' : '发送'"
            @click="working ? stopAll() : send()"
          >{{ working ? '⏹' : '➤' }}</button>
        </div>
      </div>
    </div>

    <!-- AI 接口配置（正常模态，复用全局 DialogModal） -->
    <DialogModal v-model="showConfig" title="🤖 AI 助手设置" width="small" confirm-text="保存" @confirm="saveConfig">
      <div class="ai-cfg">
        <div class="form-group">
          <label>接口地址（OpenAI 兼容）</label>
          <input v-model="draft.baseURL" type="text" placeholder="如 https://api.deepseek.com/v1" />
        </div>
        <div class="form-group">
          <label>API Key</label>
          <input v-model="draft.apiKey" type="password" data-ai-id="ai-cfg-key" placeholder="sk-..." autocomplete="off" />
        </div>
        <div class="form-group">
          <label>模型名</label>
          <input v-model="draft.model" type="text" placeholder="如 deepseek-chat / gpt-4o-mini / glm-4-flash" />
        </div>
        <div class="form-group">
          <label>请求模式</label>
          <select v-model="draft.requestMode">
            <option value="auto">自动（直连失败走中转池）</option>
            <option value="direct">仅直连</option>
            <option value="relay">强制走中转池</option>
          </select>
        </div>
        <p class="ai-cfg-hint">
          协议模式：<strong>{{ protocolMode === 'tools' ? '原生函数调用' : protocolMode === 'compat' ? '兼容模式（JSON 计划）' : protocolMode === 'checking' ? '检测中…' : '未检测（发送消息时自动探测）' }}</strong>——支持工具调用的模型可执行更复杂任务，不支持时自动降级。
          DeepSeek / Kimi / GLM / OpenAI 官方接口浏览器可直连；若你的端点不允许跨域，在「设置 → 通用设置」配置中转站点池后选择自动/强制中转即可。
          Key 明文保存在本机浏览器（与面板私钥同级存储），建议使用限额 Key。
        </p>
      </div>
    </DialogModal>
  </Teleport>
</template>

<style scoped>
/* ============ 悬浮层容器：不阻挡主页 ============ */
.ai-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: var(--z-ai);
}

/* ============ 气泡 ============ */
.ai-fab {
  position: fixed;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: var(--card);
  box-shadow: var(--shadow-lg);
  font-size: 1.5rem;
  cursor: grab;
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
  /* 📱 拖拽把手：禁止浏览器把手势判定为页面滚动（否则触屏拖动会被 pointercancel 掐断） */
  touch-action: none;
}
.ai-fab:active { cursor: grabbing; }
.ai-fab:hover { transform: scale(1.08); }
.ai-fab.working { border-color: var(--primary); }
.ai-fab-pulse {
  position: absolute;
  top: -3px; right: -3px;
  width: 12px; height: 12px;
  border-radius: 50%;
  background: var(--primary);
  animation: ai-pulse 1.2s infinite;
}
@keyframes ai-pulse {
  0% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.5); }
  70% { box-shadow: 0 0 0 8px rgba(59, 130, 246, 0); }
  100% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0); }
}

/* ============ 面板 ============ */
.ai-panel {
  position: fixed;
  width: 384px;
  max-width: calc(100vw - 24px);
  height: min(560px, calc(100vh - 110px));
  display: flex;
  flex-direction: column;
  pointer-events: auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}

.ai-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  cursor: move;
  user-select: none;
  /* 📱 拖拽把手：同 .ai-fab，触屏拖动不被滚动接管 */
  touch-action: none;
}
.ai-title { font-weight: 600; font-size: 0.95rem; color: var(--text); white-space: nowrap; }
.ai-header-actions { display: flex; align-items: center; gap: 4px; }
.ai-icon-btn {
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 0.95rem;
  cursor: pointer;
  padding: 3px 6px;
  border-radius: 6px;
  line-height: 1.4;
}
.ai-icon-btn:hover { background: var(--hover-bg); color: var(--text); }
.ai-icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.ai-icon-btn:disabled:hover { background: transparent; color: var(--muted); }
.ai-session-select {
  max-width: 130px;
  font-size: 0.8rem;
  padding: 3px 6px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
}

/* ============ 消息区 ============ */
.ai-messages {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg);
}
.ai-empty {
  text-align: center;
  color: var(--muted);
  font-size: 0.82rem;
  line-height: 1.8;
  padding: 20px 8px;
}
.ai-msg {
  max-width: 88%;
  padding: 8px 12px;
  border-radius: 12px;
  font-size: 0.86rem;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.ai-msg.user {
  align-self: flex-end;
  background: var(--primary);
  color: #fff;
  border-bottom-right-radius: 4px;
}
.ai-msg.assistant {
  align-self: flex-start;
  background: var(--card);
  border: 1px solid var(--border);
  color: var(--text);
  border-bottom-left-radius: 4px;
}
.ai-msg.assistant.thinking { color: var(--muted); font-style: italic; }
/* 流式输出中：消息尾部闪烁光标，定稿后随 streaming class 移除 */
.ai-msg.assistant.streaming::after {
  content: '▌';
  margin-left: 1px;
  color: var(--primary);
  animation: ai-caret 0.9s steps(1) infinite;
}
@keyframes ai-caret { 50% { opacity: 0; } }
.ai-msg.ctx {
  align-self: center;
  background: transparent;
  color: var(--muted);
  font-size: 0.75rem;
  padding: 2px;
}

/* ============ 执行计划 trace 卡片 ============ */
.ai-trace {
  align-self: stretch;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 8px 10px;
  font-size: 0.8rem;
}
.ai-trace-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
  color: var(--text-soft);
  margin-bottom: 6px;
  font-size: 0.78rem;
}
.ai-stop-btn {
  border: 1px solid var(--danger);
  background: transparent;
  color: var(--danger);
  border-radius: 20px;
  font-size: 0.72rem;
  padding: 2px 10px;
  cursor: pointer;
}
.ai-stop-btn:hover { background: var(--chip-offline-bg); }
.ai-trace-step {
  display: flex;
  gap: 6px;
  padding: 3px 0;
  align-items: flex-start;
}
.ai-trace-icon { flex-shrink: 0; }
.ai-trace-body { display: flex; flex-direction: column; min-width: 0; }
.ai-trace-label { color: var(--text-soft); word-break: break-all; }
.ai-trace-step.fail .ai-trace-label { color: var(--danger); }
.ai-trace-err { color: var(--danger); font-size: 0.74rem; word-break: break-word; }
.ai-trace-obs { color: var(--muted); font-size: 0.74rem; word-break: break-word; white-space: pre-wrap; max-height: 120px; overflow-y: auto; }

/* ============ 输入区 ============ */
.ai-input-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px;
  border-top: 1px solid var(--border);
  background: var(--card);
}
.ai-input {
  flex: 1;
  resize: none;
  border: 1.5px solid var(--border);
  border-radius: 10px;
  padding: 8px 10px;
  font-size: 0.85rem;
  font-family: inherit;
  background: var(--btn-bg);
  color: var(--text);
  line-height: 1.5;
}
.ai-input:focus { outline: none; border-color: var(--primary); }
.ai-send {
  flex-shrink: 0;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: none;
  background: var(--primary);
  color: #fff;
  font-size: 1rem;
  cursor: pointer;
  transition: background 0.15s;
}
.ai-send:hover:not(:disabled) { background: var(--primary-hover); }
.ai-send:disabled { opacity: 0.45; cursor: not-allowed; }
/* 工作中=停止键：danger 红提示可中断，持续闪动吸引注意 */
.ai-send.stopping {
  background: var(--danger);
  animation: ai-stop-pulse 1.2s ease-in-out infinite;
}
.ai-send.stopping:hover { background: var(--danger); filter: brightness(1.12); }
@keyframes ai-stop-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.65; }
}
@media (prefers-reduced-motion: reduce) {
  .ai-send.stopping { animation: none; }
}

/* ============ 配置弹窗 ============ */
.ai-cfg .form-group label {
  display: block;
  font-size: 0.85rem;
  font-weight: 500;
  color: var(--text);
  margin-bottom: 6px;
}
.ai-cfg .form-group input,
.ai-cfg .form-group select {
  width: 100%;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  border: 1.5px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  font-size: 0.9rem;
}
.ai-cfg .form-group { margin-bottom: 14px; }
.ai-cfg-hint {
  font-size: 0.78rem;
  color: var(--muted);
  line-height: 1.7;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
</style>
