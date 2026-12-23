// src/lib/ai/executor.ts
// AI 助手的手：动作执行器
// - UI 动作：click / input / clear / read / navigate / theme / wait（真实事件派发，Vue v-model 原生生效）
// - api 动作：白名单快捷通道（优先于 UI 动作，一步到位；UI 没有的控制粒度只有这里能做到，
//   如"指定中转刷新某节点"——走 useNodes 同一条响应式链路，页面状态灯/toast 自动反应）
// - 安全边界：api 仅白名单；plan 步数封顶；单动作超时；遇错即停；可随时 abort

import type { AiAction, AiActionResult, AiNavigatePanel } from './types';
import { SENSITIVE_RE } from './types';
import type { AgentNode } from '../../types';
import { getAiBridge, type AiNodePanelName } from './bridge';
import { useNodes } from '../../composables/useNodes';
import { useRecycleBin } from '../../composables/useRecycleBin';
import { useNotificationCenter } from '../../composables/useNotificationCenter';
import { injectCustomStyle, injectCustomScript } from '../runtime-inject';
import { readProxyConfig, probeDomains } from '../proxy-health';
import { scheduleConfigSync } from '../config-sync-scheduler';
import { isNodeToolName } from './tools';
import { executeNodeToolCall } from './node-tools';

const MAX_PLAN_STEPS = 12;
const STEP_DELAY_MS = 280;
const TARGET_WAIT_MS = 2200;   // v-if 挂载类弹窗内容出现前的等待上限
const DEFAULT_TIMEOUT_MS = 15_000;
const API_TIMEOUT_MS = 180_000; // api 动作含网络同步，上限放宽（单节点同步自身有 15s 超时）
const MAX_BATCH_NODES = 10;

interface CustomAssetReadGate {
  query: string;
  aliases: string[];
  inspected: boolean;
  matched: boolean;
  scriptMatched: boolean;
  styleMatched: boolean;
  domMatched: boolean;
}

let customAssetReadGate: CustomAssetReadGate | null = null;

/**
 * 删除/清理类自定义资产任务的读取闸门。
 * 未先做 inspectCustomAssets 时，阻止全文读取与编辑，避免模型把无关脚本/样式灌进上下文。
 */
export function setCustomAssetReadGate(input: { query: string; aliases?: string[] } | null) {
  customAssetReadGate = input ? {
    query: String(input.query || '').trim(),
    aliases: (input.aliases || []).map(String).map(s => s.trim()).filter(Boolean).slice(0, 12),
    inspected: false,
    matched: false,
    scriptMatched: false,
    styleMatched: false,
    domMatched: false,
  } : null;
}

export function clearCustomAssetReadGate() {
  customAssetReadGate = null;
}

function customAssetGateError(): AiActionResult | null {
  const gate = customAssetReadGate;
  if (!gate) return null;
  if (!gate.inspected) {
    return { ok: false, error: '删除/清理自定义资产前必须先调用 inspectCustomAssets（只返回字符数、命中数和范围，不读取脚本/样式全文）' };
  }
  if (!gate.matched) {
    return { ok: false, error: `资产探针未发现「${gate.query || '该目标'}」在自定义脚本/样式/安全 DOM 标识中出现；不要继续读取全文或执行编辑，请如实告知用户目标不存在` };
  }
  return null;
}

function customAssetGateAllows(key: string): boolean {
  const gate = customAssetReadGate;
  if (!gate || !gate.inspected || !gate.matched) return false;
  if (key === 'kisama_custom_script') return gate.scriptMatched;
  if (key === 'kisama_custom_style') return gate.styleMatched;
  return false;
}

function countTermOccurrences(text: string, term: string): number {
  const needle = term.trim();
  if (!needle) return 0;
  let count = 0;
  let at = 0;
  const source = text.toLocaleLowerCase();
  const target = needle.toLocaleLowerCase();
  while ((at = source.indexOf(target, at)) !== -1) {
    count++;
    at += Math.max(target.length, 1);
  }
  return count;
}

function customAssetTerms(query: string, aliases: string[]): string[] {
  const terms = new Set([query.trim(), ...aliases.map(String).map(s => s.trim())].filter(Boolean));
  const q = `${query} ${aliases.join(' ')}`.toLocaleLowerCase();
  const groups: Array<{ keys: string[]; terms: string[] }> = [
    { keys: ['雪花', 'snow'], terms: ['snow', 'snowflake', 'snowflakes', 'snow-canvas'] },
    { keys: ['音乐', '播放器', 'music', 'audio', 'aplayer'], terms: ['music-player', 'aplayer', 'audio', 'soundhelix', 'aplayer.min.js'] },
    { keys: ['鼠标', '点击', '涟漪', '特效', 'effect'], terms: ['clickEffect', 'ripple', 'cursor', 'pointer', 'particle'] },
    { keys: ['动画', '动画效果', 'animation'], terms: ['animation', 'keyframes', 'transition'] },
  ];
  const specificMatched = groups.slice(0, 2).some(group => group.keys.some(k => q.includes(k.toLocaleLowerCase())));
  for (const group of groups) {
    const isBroadEffectGroup = group.keys.includes('特效') || group.keys.includes('effect');
    if (isBroadEffectGroup && specificMatched) continue;
    if (group.keys.some(k => q.includes(k.toLocaleLowerCase()))) group.terms.forEach(t => terms.add(t));
  }
  return [...terms].filter(t => t.length >= 2).slice(0, 24);
}

function safeDomAssetText(): string {
  const attrs = ['id', 'class', 'data-ai-id', 'data-ai-node', 'data-ai-item', 'role', 'title', 'aria-label'];
  return Array.from(document.querySelectorAll('[id], [class], [data-ai-id], [data-ai-node], [data-ai-item], [role], [title], [aria-label]'))
    .flatMap(el => attrs.map(a => el.getAttribute(a) || ''))
    .join(' ');
}

function apiInspectCustomAssets(args: Record<string, any>): AiActionResult {
  const query = String(args?.query ?? '').trim();
  const aliases = Array.isArray(args?.aliases) ? args.aliases.map(String) : [];
  const scope = ['all', 'script', 'style', 'dom'].includes(String(args?.scope)) ? String(args.scope) : 'all';
  if (!query && !aliases.length) throw new Error('inspectCustomAssets 需要 args.query（目标关键词）或 args.aliases（代码标识别名）');
  // 🚧 闸门外调用一律拒绝（自纠型错误）：探针只服务于删除/清理任务的前置检查。
  // 实测模型会把"未发现"观察当最终答案停手，新增任务因此什么都没写入——
  // 用 ok:false 把模型打回正确路径：新增→直接写入；查询→读取全文或如实回答
  if (!customAssetReadGate) {
    return {
      ok: false,
      error: 'inspectCustomAssets 仅用于删除/关闭/清理资产任务的前置检查，当前任务不是删除类任务，本次调用被拒绝。若用户要求新增/注入：直接调用 setCustomScript 或 setCustomStyle（merge:true）写入即可；若用户在查询：调用 getCustomScript/getCustomStyle 读取后如实回答。',
    };
  }
  const terms = customAssetTerms(query, aliases);
  const script = readCustom('kisama_custom_script');
  const style = readCustom('kisama_custom_style');
  const dom = safeDomAssetText();
  const scriptHits = terms.reduce((n, t) => n + countTermOccurrences(script, t), 0);
  const styleHits = terms.reduce((n, t) => n + countTermOccurrences(style, t), 0);
  const domHits = terms.reduce((n, t) => n + countTermOccurrences(dom, t), 0);
  const scriptMatched = (scope === 'all' || scope === 'script') && scriptHits > 0;
  const styleMatched = (scope === 'all' || scope === 'style') && styleHits > 0;
  const domMatched = (scope === 'all' || scope === 'dom') && domHits > 0;
  const matched = scriptMatched || styleMatched || domMatched;
  if (customAssetReadGate) {
    customAssetReadGate.inspected = true;
    customAssetReadGate.matched = matched;
    customAssetReadGate.scriptMatched = scriptMatched;
    customAssetReadGate.styleMatched = styleMatched;
    customAssetReadGate.domMatched = domMatched;
  }
  const hitParts = [
    (scope === 'all' || scope === 'script') ? `脚本命中${scriptHits}` : '',
    (scope === 'all' || scope === 'style') ? `样式命中${styleHits}` : '',
    (scope === 'all' || scope === 'dom') ? `DOM安全标识命中${domHits}` : '',
  ].filter(Boolean).join('，');
  const known: string[] = [];
  if (terms.some(t => ['snow', 'snowflake', 'snow-canvas'].includes(t.toLocaleLowerCase()))) known.push(`snow/snowflake:${scriptHits + styleHits + domHits > 0 ? '可能存在' : '未发现'}`);
  if (terms.some(t => ['music-player', 'aplayer', 'audio', 'soundhelix'].includes(t.toLocaleLowerCase()))) known.push(`music-player/aplayer/audio:${scriptHits + styleHits + domHits > 0 ? '可能存在' : '未发现'}`);
  // 未命中提示按任务类型区分：删除类（有闸门）→ 停止修改；非闸门场景（新增前查重）→ 可直接写入
  const missHint = customAssetReadGate
    ? '未发现目标，不应继续读取全文或修改'
    : '未发现同名既有资产：若是新增/注入任务，直接 setCustomScript/setCustomStyle 写入即可（注意避免重复添加同款）';
  return {
    ok: true,
    observed: `资产探针「${query || aliases[0]}」：脚本${script.length}字符，样式${style.length}字符；${hitParts || '未扫描'}；${matched ? '发现目标候选，可读取对应范围并编辑' : missHint}${known.length ? `；${known.join('，')}` : ''}`,
    meta: { assetProbe: true, query, aliases, scope, matched, scriptMatched, styleMatched, domMatched, scriptHits, styleHits, domHits, scriptLength: script.length, styleLength: style.length },
  };
}

// ==================== 停止控制 ====================
let aborted = false;

export function abortExecution() {
  aborted = true;
}

/** 任务开始前重置停止标志（工具循环/计划执行共用） */
export function resetAbortFlag() {
  aborted = false;
}

/** 是否被用户停止过（本次执行起算） */
export function wasAborted() {
  return aborted;
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function abortableSleep(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (aborted) return;
    await sleep(Math.min(60, end - Date.now()));
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  // 💡 timer 落引用，p 胜出时 finally 清理：避免每步动作遗留一个最长 180s 的悬挂 timer
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`动作超时(${Math.round(ms / 1000)}s): ${label}`)), ms);
    }),
  ]);
}

// ==================== 高亮反馈（让用户看见 AI 在操作哪个元素） ====================
function ensureFlashStyle() {
  if (document.getElementById('kisama-ai-executor-style')) return;
  const style = document.createElement('style');
  style.id = 'kisama-ai-executor-style';
  style.textContent = `
    .kisama-ai-flash {
      position: fixed; z-index: 2147483000; pointer-events: none;
      border: 2px solid #3b82f6; border-radius: 8px;
      box-shadow: 0 0 0 4px rgba(59, 130, 246, 0.25);
      background: rgba(59, 130, 246, 0.08);
      transition: all 0.25s ease; animation: kisamaAiFlashFade 0.9s ease forwards;
    }
    @keyframes kisamaAiFlashFade {
      0% { opacity: 1; } 60% { opacity: 1; } 100% { opacity: 0; }
    }
  `;
  document.head.appendChild(style);
}

function flashElement(el: Element) {
  try {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    const flash = document.createElement('div');
    flash.className = 'kisama-ai-flash';
    flash.style.left = `${rect.left - 3}px`;
    flash.style.top = `${rect.top - 3}px`;
    flash.style.width = `${rect.width + 6}px`;
    flash.style.height = `${rect.height + 6}px`;
    document.body.appendChild(flash);
    setTimeout(() => flash.remove(), 950);
  } catch { /* 高亮失败不影响动作本身 */ }
}

// ==================== 目标解析 ====================
function isVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none';
}

async function resolveTarget(selector: string): Promise<Element> {
  const deadline = Date.now() + TARGET_WAIT_MS;
  for (;;) {
    if (aborted) throw new Error('已被用户停止');
    let all: Element[];
    try {
      all = Array.from(document.querySelectorAll(selector));
    } catch (e: any) {
      // 模型常误用 Playwright/jQuery 文本伪类（:has-text/:contains）或把快照 @ 前缀抄进选择器 —— 直接给出可操作的纠正提示
      throw new Error(
        `选择器不是合法 CSS（${String(e?.message || e).slice(0, 120)}）。target 必须是标准 CSS 选择器，文本定位请改用快照/页面地图里的 [data-ai-id] 锚点，列表条目用 [data-ai-item="序号"]（或 [data-ai-node="节点名"]）收窄，禁止 :has-text/:contains 等伪类、禁止把快照 @ 前缀原样写进选择器`
      );
    }
    const visible = all.filter(isVisible);
    if (visible.length === 1) return visible[0];
    if (all.length > 1 && visible.length > 1) {
      throw new Error(`选择器命中 ${visible.length} 个元素，请使用更精确的选择器（如 [data-ai-id="..."]，或 [data-ai-node="节点名"]/[data-ai-item="序号"] 收窄到单个条目）`);
    }
    if (all.length === 1) return all[0];
    if (Date.now() >= deadline) {
      // 类名漏点是最常见笔误：[node-table-wrapper] 像是想写 .node-table-wrapper，给可操作的纠正提示
      const tagSel = selector.match(/^\[([a-zA-Z][\w-]*)\]$/);
      if (tagSel) throw new Error(`元素不存在或不可见: ${selector}。疑似想用类选择器 .${tagSel[1]}（少写了点）——请确认后重试`);
      throw new Error(`元素不存在或不可见: ${selector}（弹窗可能尚未打开，可先 navigate）`);
    }
    await sleep(120);
  }
}

function isSensitiveElement(el: Element): boolean {
  if (el.hasAttribute('data-ai-sensitive') && el.getAttribute('data-ai-sensitive') !== 'false') return true;
  if (el instanceof HTMLInputElement && el.type === 'password') return true;
  const sig = [
    el.getAttribute('data-ai-id') || '',
    el.id || '',
    el.getAttribute('name') || '',
    el.getAttribute('placeholder') || '',
    el.getAttribute('title') || '',
  ].join(' ');
  return SENSITIVE_RE.test(sig);
}

// ==================== UI 动作实现 ====================
function dispatchClick(el: Element) {
  const rect = el.getBoundingClientRect();
  const init: MouseEventInit = {
    bubbles: true, cancelable: true, composed: true,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
  };
  try {
    el.dispatchEvent(new PointerEvent('pointerdown', init));
    el.dispatchEvent(new MouseEvent('mousedown', init));
    el.dispatchEvent(new PointerEvent('pointerup', init));
    el.dispatchEvent(new MouseEvent('mouseup', init));
  } catch { /* PointerEvent 不可用时退化为纯 click */ }
  el.dispatchEvent(new MouseEvent('click', init));
}

function readElementText(el: Element): string {
  const masked = maskSensitiveValue(el);
  if (masked !== null) return masked;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.value.slice(0, 300) || '(空)';
  }
  if (el instanceof HTMLSelectElement) {
    return `已选: ${el.value}`;
  }
  // 带出 className 供模型推断样式选择器（如 ai-recycle-fab → .rb-fab）
  const cls = el.getAttribute('class');
  const clsPart = cls ? ` class="${cls.slice(0, 80)}"` : '';
  const text = (el.textContent || '').trim().slice(0, 200);
  return `${el.tagName.toLowerCase()}${clsPart}${text ? ` "${text}"` : ' (无文本)'}`;
}

/** 几何信息：修位置类任务靠它闭环 —— 文本级 read 看不出"改了 CSS 却没改对位置" */
function readElementGeometry(el: Element): string {
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const parts = [
    `rect{top:${Math.round(r.top)},right:${Math.round(r.right)},bottom:${Math.round(r.bottom)},left:${Math.round(r.left)}}`,
    `pos:${cs.position}`,
  ];
  // 背景信息：背景类任务（换背景图/改底色）完成与否的唯一可见证据
  const bgImg = cs.backgroundImage;
  if (bgImg && bgImg !== 'none') {
    parts.push(`bg-img:${bgImg.length > 90 ? bgImg.slice(0, 90) + '…' : bgImg}`);
  } else {
    parts.push(`bg-img:none bg-color:${cs.backgroundColor}`);
  }
  if (cs.position === 'fixed' || cs.position === 'absolute') {
    const op = (el as HTMLElement).offsetParent;
    if (!op) {
      parts.push('offsetParent:null(相对视口定位)');
    } else {
      const opCls = String((op as HTMLElement).className || '').split(/\s+/).slice(0, 2).join('.');
      parts.push(`offsetParent:${op.tagName.toLowerCase()}${opCls ? '.' + opCls : ''}`
        + (cs.position === 'fixed' ? ' ⚠️fixed但相对该祖先定位(祖先有transform/filter/backdrop-filter)，top/right/bottom/left按它的盒子算' : ''));
    }
  }
  return parts.join(' ');
}

/** read 的完整输出：几何（含 bg-color 等样式证据）在前 + 文本在后。
 *  顺序是硬约束：观察回传有截断（observCap——read 属 300 字符档），文本（如整个节点列表）
 *  轻松吃满配额把 bg-color 挤进截断区，模型就永远看不到样式证据 → 盲改样式静默失败。 */
function readElement(el: Element): string {
  const masked = maskSensitiveValue(el);
  if (masked !== null) return masked;
  return `${readElementGeometry(el)} ${readElementText(el)}`;
}

/** 敏感字段值掩码：非敏感字段返回 null 走正常读取 */
function maskSensitiveValue(el: Element): string | null {
  if (!isSensitiveElement(el)) return null;
  const v = (el as HTMLInputElement).value ?? (el as HTMLTextAreaElement).value ?? '';
  return v ? `[密钥/敏感字段·已脱敏·长度${v.length}]` : '(空)';
}

function setInputValue(el: Element, rawValue: string) {
  const value = String(rawValue);
  if (el instanceof HTMLInputElement && el.type === 'checkbox') {
    el.checked = value === 'true' || value === '1' || value === '是';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'file')) {
    throw new Error(`暂不支持程序化操作 ${el.type} 输入框`);
  }
  (el as HTMLElement).focus?.();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    // select 场景与显式 @change 监听者（如筛选条/文件管理器）依赖 change
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el instanceof HTMLSelectElement) {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    throw new Error(`目标不是可输入元素: ${el.tagName}`);
  }
}

async function navigate(action: Extract<AiAction, { type: 'navigate' }>): Promise<AiActionResult> {
  const bridge = getAiBridge();
  if (!bridge) throw new Error('面板尚未完成初始化');
  const panel = action.panel as AiNavigatePanel;

  switch (panel) {
    case 'node-form':
      bridge.openNodeForm();
      return { ok: true, observed: '已打开节点表单弹窗' };

    case 'settings': {
      bridge.openSettings();
      if (action.tab) {
        const tabBtn = await resolveTarget(`[data-ai-id="ai-setting-tab-${action.tab}"]`);
        flashElement(tabBtn);
        dispatchClick(tabBtn);
        return { ok: true, observed: `已打开设置并切到 ${action.tab} 子页` };
      }
      return { ok: true, observed: '已打开设置弹窗' };
    }

    case 'node-panel': {
      const target = (action.target || '') as AiNodePanelName;
      const valid: AiNodePanelName[] = ['terminal', 'terminal2', 'fileManager', 'taskManager', 'aiPrompt', 'argoTunnel'];
      if (!valid.includes(target)) {
        throw new Error(`node-panel 的 target 必须是 ${valid.join('/')}`);
      }
      if (!action.node) throw new Error('node-panel 需要提供 node（节点名称或 id）');
      const ok = bridge.openNodePanel(target, action.node);
      if (!ok) throw new Error(`找不到节点: ${action.node}（可先用 api getNodeList 查询名称）`);
      return { ok: true, observed: `已打开节点 ${action.node} 的 ${target} 面板` };
    }

    case 'notifications': {
      const btn = await resolveTarget('[data-ai-id="ai-notify-toggle"]');
      flashElement(btn);
      dispatchClick(btn);
      return { ok: true, observed: '已打开通知中心抽屉' };
    }

    case 'recycle-bin': {
      const btn = await resolveTarget('[data-ai-id="ai-recycle-fab"]');
      flashElement(btn);
      dispatchClick(btn);
      return { ok: true, observed: '已打开回收站抽屉' };
    }

    case 'agent-download':
      bridge.openAgentDownload();
      return { ok: true, observed: '已打开探针下载弹窗' };

    default:
      throw new Error(`未知的 navigate 目标: ${panel}`);
  }
}

// ==================== api 白名单（快捷通道） ====================
function normalizeProxyDomain(proxy?: string): string | undefined {
  const p = (proxy || '').trim().replace(/\/+$/, '');
  return p || undefined;
}

async function apiListProxies(): Promise<AiActionResult> {
  const cfg = readProxyConfig();
  if (!cfg || !cfg.enabled || !Array.isArray(cfg.domains) || cfg.domains.length === 0) {
    return { ok: true, observed: '中转池未启用或未配置（可在 设置→通用设置 中配置）' };
  }
  const healthy = cfg.healthyDomains?.length ? cfg.healthyDomains : cfg.domains;
  return {
    ok: true,
    observed: `中转池: enabled=${cfg.enabled}, allSites=${!!cfg.allSites}\n全部站点(${cfg.domains.length}): ${cfg.domains.join(', ')}\n绿灯池(${healthy.length}): ${healthy.join(', ')}`,
  };
}

async function apiSyncNode(args: Record<string, any>): Promise<AiActionResult> {
  const nameOrId = String(args?.node ?? '').trim();
  if (!nameOrId) throw new Error('syncNode 需要 args.node（节点名称或 id）');
  const { nodes, syncNodeBaseInfo } = useNodes();
  const node = nodes.value.find(n => n.name === nameOrId || n.id === nameOrId);
  if (!node) throw new Error(`找不到节点: ${nameOrId}（可先调用 getNodeList 获取准确名称）`);
  const proxy = normalizeProxyDomain(args?.proxy);
  const prevStatus = node.status;
  await syncNodeBaseInfo(node.id, { forceProxy: proxy });
  const after = nodes.value.find(n => n.id === node.id);
  return {
    ok: true,
    observed: `节点 ${node.name} 同步完成，状态 ${prevStatus || 'unknown'} → ${after?.status || 'unknown'}${proxy ? `（指定中转: ${proxy}）` : ''}`,
  };
}

/**
 * 🚩 强制重新探测指定节点的 IP 情报（国旗 + ISP 定性）——真实探测链（gbjs.sld.tw→备份→country.is），
 * 绕过缓存；单节点 args.node / 批量 args.nodes 数组，逐节点错误隔离
 */
async function apiProbeIpInfo(args: Record<string, any>): Promise<AiActionResult> {
  const single = String(args?.node ?? '').trim();
  const list = Array.isArray(args?.nodes) ? args.nodes.map(String) : [];
  if (!single && !list.length) throw new Error('probeIpInfo 需要 args.node（节点名称或 id）或 args.nodes（名称数组）');
  const targets = single ? [single] : list;
  if (targets.length > MAX_BATCH_NODES) throw new Error(`单次最多探测 ${MAX_BATCH_NODES} 个节点`);
  const { probeNodeIpInfo } = useNodes();
  const parts: string[] = [];
  for (const t of targets) {
    if (aborted) break;
    try {
      parts.push(await probeNodeIpInfo(t));
    } catch (e: any) {
      parts.push(`❌ ${e?.message || String(e)}`);
    }
  }
  const fails = parts.filter(p => p.startsWith('❌')).length;
  if (fails === parts.length) return { ok: false, error: parts.join(' | ') };
  return { ok: true, observed: parts.join(' | ') };
}

async function apiAddNodes(args: Record<string, any>): Promise<AiActionResult> {
  const list = Array.isArray(args?.nodes) ? args.nodes : [];
  if (!list.length) throw new Error('addNodes 需要 args.nodes 数组');
  if (list.length > MAX_BATCH_NODES) throw new Error(`单次最多添加 ${MAX_BATCH_NODES} 个节点`);
  const { addNode } = useNodes();
  const okNames: string[] = [];
  const fails: string[] = [];
  for (const item of list) {
    if (aborted) break;
    const name = String(item?.name ?? '').trim();
    const domain = String(item?.domain ?? '').trim().replace(/\/+$/, '');
    if (!name || !domain) { fails.push(`${name || domain || '(空)'}: 缺少 name/domain`); continue; }
    try {
      await addNode(name, domain, item.eciesPrivateKey, item.ecdsaPrivateKey, item.incognitoMode);
      okNames.push(name);
    } catch (e: any) {
      fails.push(`${name}: ${e?.message || '添加失败'}`);
    }
  }
  const parts = [`已添加 ${okNames.length}/${list.length} 个节点`];
  if (okNames.length) parts.push(`成功: ${okNames.join(', ')}`);
  if (fails.length) parts.push(`失败: ${fails.join('; ')}`);
  if (!okNames.length && fails.length) return { ok: false, error: parts.join(' | ') };
  return { ok: true, observed: parts.join(' | ') };
}

/** 🗄️ 批量移入回收站（软删除）：nodes 为精确名称/id，先用 getNodeList 查名单，不接受筛选条件 */
async function apiRemoveNodes(args: Record<string, any>): Promise<AiActionResult> {
  const list = Array.isArray(args?.nodes) ? args.nodes.map(String) : [];
  if (!list.length) throw new Error('removeNodes 需要 args.nodes 数组（节点名称或 id，精确匹配；先用 getNodeList 查准确名单）');
  if (list.length > MAX_BATCH_NODES) throw new Error(`单次最多移除 ${MAX_BATCH_NODES} 个节点`);
  const { nodes, deleteNode } = useNodes();
  const okNames: string[] = [];
  const fails: string[] = [];
  for (const t of list) {
    if (aborted) break;
    const target = String(t).trim();
    const node = nodes.value.find(n => n.name === target || n.id === target);
    if (!node) { fails.push(`${target}: 未找到（名称/id 需精确匹配）`); continue; }
    deleteNode(node.id);
    okNames.push(node.name);
  }
  const parts = [`已移入回收站 ${okNames.length}/${list.length} 个节点（误删可用 restoreNodes 恢复）`];
  if (okNames.length) parts.push(`成功: ${okNames.join(', ')}`);
  if (fails.length) parts.push(`失败: ${fails.join('; ')}`);
  if (!okNames.length && fails.length) return { ok: false, error: parts.join(' | ') };
  return { ok: true, observed: parts.join(' | ') };
}

/** 🗄️ 回收站清单（只读）：删除任务核对结果 / 恢复前查准确名称 */
function apiListRecycleBin(): AiActionResult {
  const { recycledNodes } = useRecycleBin();
  if (!recycledNodes.value.length) return { ok: true, observed: '回收站为空' };
  const lines = recycledNodes.value.map(n =>
    `- ${n.name} | ${n.domain} | id=${n.id} | 冻结于 ${new Date(n.deletedAt).toLocaleString()}`
  );
  return { ok: true, observed: `回收站共 ${recycledNodes.value.length} 个冻结节点：\n${lines.join('\n')}` };
}

/** 🗄️ 从回收站恢复：编排与回收站 UI 一致（取出冻结副本 → 写回活跃列表；同 id 已在列表则仅清冻结副本） */
async function apiRestoreNodes(args: Record<string, any>): Promise<AiActionResult> {
  const list = Array.isArray(args?.nodes) ? args.nodes.map(String) : [];
  if (!list.length) throw new Error('restoreNodes 需要 args.nodes 数组（回收站中的节点名称或 id，可先 listRecycleBin 查询）');
  if (list.length > MAX_BATCH_NODES) throw new Error(`单次最多恢复 ${MAX_BATCH_NODES} 个节点`);
  const { recycledNodes, takeFromRecycleBin } = useRecycleBin();
  const { restoreNode } = useNodes();
  const okParts: string[] = [];
  const fails: string[] = [];
  for (const t of list) {
    if (aborted) break;
    const target = String(t).trim();
    const frozen = recycledNodes.value.find(n => n.name === target || n.id === target);
    if (!frozen) { fails.push(`${target}: 回收站中未找到`); continue; }
    const taken = takeFromRecycleBin(frozen.id);
    if (!taken) { fails.push(`${target}: 取出冻结副本失败`); continue; }
    if (restoreNode(taken)) okParts.push(taken.name);
    else okParts.push(`${taken.name}(已在活跃列表，仅清除冻结副本)`);
  }
  const parts = [`已恢复 ${okParts.length}/${list.length} 个节点（恢复后为离线状态，可用 syncNode 重连）`];
  if (okParts.length) parts.push(`成功: ${okParts.join(', ')}`);
  if (fails.length) parts.push(`失败: ${fails.join('; ')}`);
  if (!okParts.length && fails.length) return { ok: false, error: parts.join(' | ') };
  return { ok: true, observed: parts.join(' | ') };
}

/**
 * 🌐 修改中转池配置（增删域名/启停/allSites）：校验规则镜像设置页（https:// 前缀、去重、启用需非空池），
 * 写入后立即 probeDomains 实测探活回写绿灯池（全灭降级全量池，与后台探测策略一致）——
 * 不走 probeProxyPoolHealth 以绕开 10s 冷却，保证结果确定
 */
async function apiUpdateProxyPool(args: Record<string, any>): Promise<AiActionResult> {
  const add = Array.isArray(args?.add) ? args.add.map(String) : [];
  const remove = Array.isArray(args?.remove) ? args.remove.map(String) : [];
  const enabled = typeof args?.enabled === 'boolean' ? args.enabled : undefined;
  const allSites = typeof args?.allSites === 'boolean' ? args.allSites : undefined;
  if (!add.length && !remove.length && enabled === undefined && allSites === undefined) {
    throw new Error('updateProxyPool 至少需要一项变更：add / remove / enabled / allSites');
  }
  const badAdd = add.map(s => s.trim()).filter(d => d && !/^https:\/\//.test(d));
  if (badAdd.length) throw new Error(`中转域名必须以 https:// 开头: ${badAdd.join(', ')}`);

  const prev = readProxyConfig() || { enabled: false, domains: [] as string[] };
  const domains = [...(Array.isArray(prev.domains) ? prev.domains : [])];
  for (const raw of add) {
    const d = raw.trim().replace(/\/+$/, '');
    if (d && !domains.includes(d)) domains.push(d);
  }
  const removeNotes: string[] = [];
  for (const raw of remove) {
    const d = raw.trim().replace(/\/+$/, '');
    const idx = domains.indexOf(d);
    if (idx === -1) removeNotes.push(`${d}: 池中不存在（跳过）`);
    else domains.splice(idx, 1);
  }
  if ((enabled ?? prev.enabled) === true && domains.length === 0) {
    throw new Error('中转池为空时不能启用（enabled=true），请先 add 至少一个 https:// 域名');
  }
  // 旧绿灯池与新池取交集防残留已移除域名；探活后覆盖
  let healthy = (Array.isArray(prev.healthyDomains) ? prev.healthyDomains : []).filter(d => domains.includes(d));
  const nextEnabled = enabled ?? !!prev.enabled;
  const nextAllSites = allSites ?? !!prev.allSites;
  const writeCfg = () => {
    localStorage.setItem('kisama_proxy_config',
      JSON.stringify({ enabled: nextEnabled, allSites: nextAllSites, domains, healthyDomains: healthy }));
    // ☁️ AI 增删中转站属配置意图 → 数秒内上云（防抖自动合并探测后的第二次回写；
    // 探活运行时路径 proxy-health.ts 的回写不触发）
    scheduleConfigSync('ai-proxy-pool');
  };
  writeCfg();

  let degradeNote = '';
  if (nextEnabled && domains.length) {
    const alive = await probeDomains(domains);
    const aliveDomains = domains.filter(d => alive[d]);
    if (aliveDomains.length) {
      healthy = aliveDomains;
    } else {
      // 全灭平滑降级回全量池（与后台探测策略一致）——必须显式标注，否则模型/用户会把降级误读成"全部绿灯"
      healthy = [...domains];
      degradeNote = `⚠️ 实测探活 0/${domains.length} 全部不可达（域名无效或探针无法透传），绿灯池为降级回退的全量池而非真实存活`;
    }
    writeCfg();
  }
  const parts = [
    `中转池已更新: enabled=${nextEnabled}, allSites=${nextAllSites}, 共 ${domains.length} 站`,
    add.length ? `新增: ${add.join(', ')}` : '',
    remove.length ? `移除: ${removeNotes.length ? removeNotes.join('; ') : '完成'}` : '',
    `绿灯池(${healthy.length}): ${healthy.join(', ') || '(无)'}`,
    degradeNote,
  ].filter(Boolean);
  return { ok: true, observed: `${parts.join('；')}。可用 listProxies 复核${degradeNote ? '。请注意如实向用户转述降级情况，不要说成全部可用' : ''}` };
}

/**
 * ✏️ 修改节点连接信息（域名/名称/密钥/无痕模式）：镜像 App.vue 编辑提交规则——
 * 换 domain 时刚性重置 createdAt 并作废 shz 动态隧道缓存，且立即走 agent-client
 * 底层加密连接重连验证（等价用户手动编辑后刷新）；仅改名/开关不重连
 */
async function apiUpdateNodes(args: Record<string, any>): Promise<AiActionResult> {
  const list = Array.isArray(args?.nodes) ? args.nodes : [];
  if (!list.length) throw new Error('updateNodes 需要 args.nodes 数组（每项必须含 node 字段定位节点）');
  if (list.length > MAX_BATCH_NODES) throw new Error(`单次最多修改 ${MAX_BATCH_NODES} 个节点`);
  const { nodes, updateNode, syncNodeBaseInfo } = useNodes();
  const parts: string[] = [];
  let failCount = 0;
  for (const item of list) {
    if (aborted) break;
    const target = String(item?.node ?? '').trim();
    if (!target) { parts.push('❌ 缺少 node 字段（节点名称或 id）'); failCount++; continue; }
    const node = nodes.value.find(n => n.name === target || n.id === target);
    if (!node) { parts.push(`❌ ${target}: 未找到（名称/id 需精确匹配，可先 getNodeList 查询）`); failCount++; continue; }

    const updates: Partial<AgentNode> = {};
    if (item.name !== undefined && String(item.name).trim()) updates.name = String(item.name).trim();
    if (item.incognitoMode !== undefined) updates.incognitoMode = !!item.incognitoMode;
    if (item.eciesPrivateKey !== undefined) updates.eciesPrivateKey = String(item.eciesPrivateKey).trim() || undefined;
    if (item.ecdsaPrivateKey !== undefined) updates.ecdsaPrivateKey = String(item.ecdsaPrivateKey).trim() || undefined;
    if (item.domain !== undefined) {
      const cleanDomain = String(item.domain).trim().replace(/\/+$/, '');
      const originalDomain = (node.domain || '').trim().replace(/\/+$/, '');
      if (cleanDomain && cleanDomain !== originalDomain) {
        updates.domain = cleanDomain;
        updates.createdAt = Date.now();
        updates.resolvedUrl = undefined;
      }
    }
    const changedKeys = Object.keys(updates);
    if (!changedKeys.length) { parts.push(`⚠️ ${node.name}: 没有实际变更（域名为空或与原值相同）`); continue; }
    updateNode(node.id, updates);

    if (updates.domain !== undefined) {
      try {
        await syncNodeBaseInfo(node.id);
        const after = nodes.value.find(n => n.id === node.id);
        parts.push(`✅ ${node.name}: 域名 → ${updates.domain}，重连完成（${node.status || 'unknown'} → ${after?.status || 'unknown'}）`);
      } catch (e: any) {
        const after = nodes.value.find(n => n.id === node.id);
        parts.push(`⚠️ ${node.name}: 域名已更新为 ${updates.domain}，但重连失败（${e?.message || String(e)}），当前状态 ${after?.status || 'unknown'}`);
        failCount++;
      }
    } else {
      parts.push(`✅ ${node.name}: 已更新 ${changedKeys.join('/')}`);
    }
  }
  const okCount = parts.filter(p => p.startsWith('✅')).length;
  if (!okCount && failCount) return { ok: false, error: parts.join(' | ') };
  return { ok: true, observed: parts.join(' | ') };
}

function apiGetNodeList(): AiActionResult {
  const { nodes } = useNodes();
  // 按状态分组、非在线组排最前：小模型在 35 行无序长列表里逐行筛 offline 会漏读
  // （实测 4 个 offline 只答出 1 个）——确定性筛选交给代码，模型照抄分组即可
  const groups: Record<string, typeof nodes.value> = {};
  for (const n of nodes.value) {
    const st = n.status || 'unknown';
    (groups[st] ||= []).push(n);
  }
  const order = ['offline', 'error', 'online', 'unknown'];
  const stat = order.filter((k) => groups[k]?.length).map((k) => `${k} ${groups[k].length}`).join(' / ');
  // 协议统计：域名形态（https:// / http:// / 端口直连）——"https节点有几个"类问题直接引用
  const https = nodes.value.filter((n) => n.domain.startsWith('https://')).length;
  const http = nodes.value.filter((n) => /^http:\/\//.test(n.domain)).length;
  const plain = nodes.value.length - https - http;
  const httpsNames = nodes.value.filter((n) => n.domain.startsWith('https://')).map((n) => n.name).join('、') || '(无)';
  const fmt = (n: typeof nodes.value[number]) =>
    `- ${n.name} | ${n.domain}${n.baseinfo?.ipv4 ? ` | ${n.baseinfo.ipv4}` : ''}`;
  const sections = order
    .filter((k) => groups[k]?.length)
    .map((k) => `【${k} ${groups[k].length}】\n${groups[k].map(fmt).join('\n')}`);
  return { ok: true, observed: `共 ${nodes.value.length} 个节点（${stat || '空'}）；协议：https ${https} / http ${http} / 端口直连 ${plain}\nhttps 节点：${httpsNames}\n${sections.join('\n') || '(空)'}` };
}

async function apiClearNotifications(): Promise<AiActionResult> {
  const { toastHistory, announcements, clearNotifications } = useNotificationCenter();
  const before = toastHistory.value.length + announcements.value.length;
  clearNotifications();
  return { ok: true, observed: `已清空 ${before} 条通知消息` };
}

function readCustom(key: string): string {
  return localStorage.getItem(key) || '';
}

function writeCustom(key: string, value: string) {
  localStorage.setItem(key, value);
  // ☁️ AI 写自定义样式/脚本属配置意图（kisama_custom_style/script 进同步包）→ 数秒内上云
  scheduleConfigSync('ai-custom-written');
}

/**
 * 写入后自动复核（防"写了但没生效/被覆盖/删除不彻底"的静默失败）：
 * - localStorage 读回与期望一致（持久化自检）
 * - style：注入 <style id="kisama-injected-styles"> 内容精确一致（textContent 直写）
 * - script：挂件容器存在 + 期望内容开头出现在容器内（innerHTML 有实体归一化，做包含校验）
 * - goneMarkers：删除类操作验证目标片段确实从存储与注入元素双双消失
 * 复核失败返回原因，成功返回 null —— 由调用方转为 ok:false 让模型自纠，杜绝"谎报已生效"
 */
function verifyCustomApplied(key: string, final: string, opts: { style?: boolean; script?: boolean; goneMarkers?: string[] }): string | null {
  const stored = localStorage.getItem(key);
  if (stored !== final) {
    return `持久化读回不一致（localStorage=${stored?.length ?? 0} 字符，期望=${final.length} 字符），可能被其他流程覆盖`;
  }
  const el = document.getElementById(opts.style ? 'kisama-injected-styles' : 'kisama-injected-widgets');
  if (opts.style) {
    if (!el) return '样式注入元素 #kisama-injected-styles 不存在（注入器未执行）';
    if (el.textContent !== final) return '注入的样式元素内容与期望不一致（注入器可能被覆盖）';
  }
  if (opts.script) {
    if (!el) return '脚本挂件容器 #kisama-injected-widgets 不存在（注入器未执行）';
    if (!el.innerHTML.includes(final.slice(0, 60))) return '挂件容器中未找到刚写入的内容开头（注入未生效）';
  }
  for (const m of opts.goneMarkers ?? []) {
    if (final.includes(m)) return `删除自检失败：「${m.slice(0, 30)}」仍存在于存储内容中`;
    if (el && (el.textContent || el.innerHTML).includes(m)) return `删除自检失败：「${m.slice(0, 30)}」仍存在于注入元素中`;
  }
  return null;
}

/**
 * 局部文本替换编辑器（样式/脚本共用）：
 * 模型只输出 search/replace 小片段，天然保留其余内容 —— 从工具层面杜绝"整份覆盖丢主题"
 * 块删除模式（searchStart/searchEnd）：删除从 searchStart 首次出现处到其后的首个 searchEnd 结束的整段——
 * 用于"删除某个挂件/特效"，只需两个短锚点（如 <canvas id="snow" 与 </script>），
 * 避免整段超长 search 精确匹配翻车（实测模型转义长片段极易失败）
 */
function apiEditCustom(
  args: Record<string, any>,
  key: string,
  reinject: (v: string) => void,
  label: string
): AiActionResult {
  const gateError = customAssetGateError();
  if (gateError) return gateError;
  if (customAssetReadGate && !customAssetGateAllows(key)) {
    return { ok: false, error: `资产探针未确认${label}中存在目标，不要直接编辑${label}` };
  }
  const search = String(args?.search ?? '');
  const replace = String(args?.replace ?? '');
  const searchStart = String(args?.searchStart ?? '');
  const searchEnd = String(args?.searchEnd ?? '');

  // ===== 块删除模式：短锚点定位整段，删掉 start 起、end 止（含两端）的连续区间 =====
  if (searchStart || searchEnd) {
    if (!searchStart || !searchEnd) {
      throw new Error(`块删除模式需要同时提供 args.searchStart 与 args.searchEnd（如 {"searchStart":"<canvas id=\\"snow\\"","searchEnd":"</script>"}）`);
    }
    const existing = readCustom(key);
    if (!existing) throw new Error(`当前自定义${label}为空，无法删除`);
    const sIdx = existing.indexOf(searchStart);
    if (sIdx === -1) {
      throw new Error(`searchStart 片段在现有${label}中未找到: ${searchStart.slice(0, 60)}`);
    }
    const eIdx = existing.indexOf(searchEnd, sIdx + searchStart.length);
    if (eIdx === -1) {
      throw new Error(`searchEnd 片段在 searchStart 之后未找到: ${searchEnd.slice(0, 60)}（注意 searchEnd 取该段自身的收尾锚点，如 </script>，不要取整段结尾）`);
    }
    const removedSeg = existing.slice(sIdx, eIdx + searchEnd.length);
    const final = existing.slice(0, sIdx) + existing.slice(eIdx + searchEnd.length);
    // 🛡️ 配平防线（样式）：块删除从规则中间切入/切出会留下孤儿片段（如残留 "peat: no-repeat; }"），
    //    破坏其后所有规则的解析——编辑后必须仍然配平，否则拒绝落盘并指引修复
    if (key === 'kisama_custom_style' && !cssBraceBalanced(final)) {
      throw new Error(`🛡️ 本次编辑后的样式花括号不平衡（多余的 } 或误删了半条规则）。常见原因：searchStart/searchEnd 锚点从一条规则中间切入/切出——先 getCustomStyle 检查锚点附近原文，把锚点对齐到完整规则的边界后重试；若编辑前样式本身已失衡，先修复失衡再做其他编辑`);
    }
    // 🧹 先清理被删除挂件遗留在页面上的孤儿元素（canvas/播放器容器等），再重注入剩余内容
    const orphanIds = key === 'kisama_custom_script' ? removeOrphanedArtifacts(removedSeg) : [];
    writeCustom(key, final);
    reinject(final);
    // 🛡️ 删除类自动复核：目标片段必须从存储与注入元素双双消失，杜绝"删了但还挂载着"的谎报
    const gone = verifyCustomApplied(key, final, {
      style: key === 'kisama_custom_style',
      script: key === 'kisama_custom_script',
      goneMarkers: [searchStart],
    });
    if (gone) return { ok: false, error: `🛡️ 删除自检失败：${gone}。请重试或换用整份重写` };
    return {
      ok: true,
      observed: `已删除${label}中「${searchStart.slice(0, 30)}…」至「${searchEnd.slice(0, 30)}」的整段并实时生效（${label}现为 ${final.length} 字符，写入自检通过：存储一致、目标片段已从注入元素消失${orphanIds.length ? `；已同步清理遗留页面元素: #${orphanIds.join(', #')}` : ''}）`,
    };
  }

  if (!search) throw new Error(`editCustom${label} 需要 args.search（要定位替换的原文片段）`);
  const existing = readCustom(key);
  if (!existing) throw new Error(`当前自定义${label}为空，无法编辑；请直接用 setCustom${label} 写入`);
  const count = existing.split(search).length - 1;
  if (count === 0) {
    // 常见连环坑：replace 的值与 search 同段（如把 blur(...) 改成 none），上一轮 all 替换会连带改掉
    // 包含相同子串的相邻行（-webkit- 前缀版），模型不知道继续逐个尝试必然全部"未找到"白烧轮次
    const stripped = search.replace(/^-webkit-/, '');
    const collateral = stripped !== search && existing.includes(stripped);
    throw new Error(
      `search 片段在现有${label}中未找到（空格/换行必须与原文完全一致）。` +
      (collateral ? `注意：不带 -webkit- 前缀的同款片段已存在（${existing.split(stripped).length - 1} 处）——如果你的上一轮替换把 -webkit- 版也连带改掉了，这就是预期结果，不要再重试本片段。` : '') +
      `若目的是删除整段挂件/特效：请改用块删除模式（args.searchStart 短起点锚点 + args.searchEnd 收尾锚点）；` +
      `若该元素本来就没有规则、目的是追加新规则，请改用 setCustom${label} {css:'新规则', merge:true} 追加（不会覆盖现有内容）`
    );
  }
  if (count > 1 && !args?.all) {
    throw new Error(`search 片段命中 ${count} 处，请扩大片段范围使其唯一后重试，或加 args.all:true 全部替换`);
  }
  const final = args?.all ? existing.split(search).join(replace) : existing.replace(search, replace);
  // 🛡️ 配平防线（样式）：局部替换可能吞掉半条规则的括号，编辑后必须仍然配平
  if (key === 'kisama_custom_style' && !cssBraceBalanced(final)) {
    throw new Error(`🛡️ 本次编辑后的样式花括号不平衡（替换片段可能吞掉了规则的 { 或 }）。请扩大 search 到完整语义单元后重试；若编辑前样式本身已失衡，先修复失衡再做其他编辑`);
  }
  writeCustom(key, final);
  reinject(final);
  // 🛡️ 替换类自动复核：持久化读回 + 注入元素一致性
  const verifyErr = verifyCustomApplied(key, final, {
    style: key === 'kisama_custom_style',
    script: key === 'kisama_custom_script',
  });
  if (verifyErr) return { ok: false, error: `🛡️ 写入自检失败：${verifyErr}。请重试` };
  return { ok: true, observed: `已替换 ${args?.all ? count : 1} 处并实时生效（${label}现为 ${final.length} 字符，写入自检通过）` };
}

/**
 * CSS 花括号配平校验（跳过字符串与注释内容）：
 * 多余的 } 会让浏览器解析器吞掉其后的所有规则（实测：body{...}} 之后追加的规则全部失效），
 * 提交前必须拦下，否则"看似写入了却完全不生效"且模型难以自查
 */
function cssBraceBalanced(css: string): boolean {
  let depth = 0;
  let inStr: string | null = null;
  let inComment = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (inComment) {
      if (ch === '*' && css[i + 1] === '/') { inComment = false; i++; }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') { inComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !inComment;
}

/**
 * 🧹 删除挂件源码后清理遗留在页面上的孤儿产物（脚本直接 appendChild 到 body 的 canvas/播放器容器等）：
 * 提取被删除片段中声明的 id="..." 并移除对应存活元素——否则脚本源已删、页面特效还在飘，
 * goneMarkers 只核对注入容器覆盖不到这类遗留，模型会误判"已删除"
 */
function removeOrphanedArtifacts(deletedSegment: string): string[] {
  const ids = [...deletedSegment.matchAll(/\bid=["']([A-Za-z][\w-]*)["']/g)].map(m => m[1]);
  const removed: string[] = [];
  for (const id of new Set(ids)) {
    for (const el of Array.from(document.querySelectorAll(`[id="${id}"]`))) {
      el.remove();
      removed.push(id);
    }
  }
  return [...new Set(removed)];
}

function apiSetCustomStyle(args: Record<string, any>): AiActionResult {
  const css = String(args?.css ?? '');
  if (!css.trim()) throw new Error('setCustomStyle 需要 args.css（完整 CSS 文本）。若想清空样式请传 force:true');
  const merge = !!args?.merge;
  const existing = readCustom('kisama_custom_style');
  const final = merge && existing ? `${existing}\n\n/* ==== AI 追加 ==== */\n${css}` : css;

  // 🛡️ 语法防线：花括号不平衡（常见为多余 }）会让浏览器吞掉其后全部规则——写入前拦下，让模型自纠
  if (!cssBraceBalanced(final)) {
    return {
      ok: false,
      error: `🛡️ 提交的 CSS 花括号不平衡（存在多余的 } 或缺失的 }）。注意：多余的右括号会让解析器吞掉其后所有规则（写了也不生效）。请修正括号配平后重新提交（必要时先 getCustomStyle 检查现有样式里的历史语法问题）`,
    };
  }

  // 🛡️ 防破坏拦截：整份替换导致既有规则大量丢失时拒绝执行，指引模型先读原文再改
  // （用户确认全部替换的场景由 args.force 逃生；拒绝结果会回传给模型自动纠正，无需人工介入）
  if (!merge && !args?.force && existing.length > 800 && css.length < existing.length * 0.6) {
    return {
      ok: false,
      error: `🛡️ 本次覆盖将把现有自定义样式从 ${existing.length} 字符缩减到 ${css.length} 字符，丢弃约 ${Math.round((1 - css.length / existing.length) * 100)}% 的既有规则（可能是整个主题）。若任务是修正局部问题：先调用 getCustomStyle 读取原文，在原文上修改/追加相关规则后整体提交；若确认要全部替换，请在 args 中加 force:true。`,
    };
  }

  writeCustom('kisama_custom_style', final);
  injectCustomStyle(final);
  // 🛡️ 写入后自动复核：持久化读回 + 注入样式元素内容一致
  const verifyErr = verifyCustomApplied('kisama_custom_style', final, { style: true });
  if (verifyErr) return { ok: false, error: `🛡️ 样式写入自检失败：${verifyErr}。请重试` };
  // 主题任务防缺腿：仅当提交的是主题配色变量（含核心主题变量）时才检查深色套，
  // 避免追加定位/局部规则时误报
  const isThemeVars = /--(primary|bg|card|text|border|surface)\b/.test(final);
  const missingDark = isThemeVars && !/data-theme\s*=\s*['"]?dark/.test(final);
  return {
    ok: true,
    observed: `样式已${merge ? '追加' : '覆盖'}并实时生效（当前共 ${final.length} 字符，写入自检通过）`
      + (missingDark ? ' ⚠️ 未包含深色模式 [data-theme=\'dark\'] 规则，主题类任务要求深浅两套' : '')
      + '。注意：若设置弹窗当前开着，请勿再点"保存生效"以免编辑器旧内容覆盖',
  };
}

async function apiSetCustomScript(args: Record<string, any>): Promise<AiActionResult> {
  const code = String(args?.code ?? '');
  if (!code.trim()) throw new Error('setCustomScript 缺少 args.code —— 动作必须形如 {"type":"api","name":"setCustomScript","args":{"code":"<script>…完整代码…</script>"}}，把要注入的完整代码原文放进 args.code（禁止空 args，也不要把 code 写到 args 外）');
  const merge = !!args?.merge;
  const existing = readCustom('kisama_custom_script');
  // 🛡️ 防破坏拦截：整份替换会清掉用户已有挂件（播放器/特效等）——拒绝执行并指引追加姿势，
  // 拒绝结果会回传给模型自动纠正（新增挂件改 merge:true；确认清空重写才 merge:false+force:true）
  if (!merge && !args?.force && existing.trim()) {
    return {
      ok: false,
      error: `🛡️ merge=false 会整份替换注入脚本，清掉已有挂件（当前已有 ${existing.length} 字符的播放器/特效等）。若要新增挂件：请在 args 加 merge:true 重新提交；若确认要清空重写全部：请加 force:true。`,
    };
  }
  const final = merge && existing ? `${existing}\n${code}` : code;
  writeCustom('kisama_custom_script', final);
  // 捕获注入脚本的同步执行错误：语法错误/运行时错误原本静默进 console，
  // 模型与执行结果都看不到，会误以为注入成功 —— 有报错必须回传 FAIL 让模型自纠
  const errs: string[] = [];
  const onErr = (e: Event) => {
    const msg = (e as ErrorEvent).message || ((e.target as HTMLScriptElement)?.src ? `外链加载失败:${(e.target as HTMLScriptElement).src}` : '未知脚本错误');
    errs.push(msg);
  };
  window.addEventListener('error', onErr, true);
  try {
    injectCustomScript(final);
    await new Promise((r) => setTimeout(r, 250));
  } finally {
    window.removeEventListener('error', onErr, true);
  }
  if (errs.length) {
    return { ok: false, observed: `脚本已写入但执行报错（${errs.slice(0, 3).join('；')}）—— 多为代码语法/引用错误（常见：字符串漏闭合引号），请修正 code 后重新注入（merge:true）` };
  }
  // 🛡️ 写入后自动复核：持久化读回 + 挂件容器包含注入内容开头
  const verifyErr = verifyCustomApplied('kisama_custom_script', final, { script: true });
  if (verifyErr) return { ok: false, error: `🛡️ 脚本写入自检失败：${verifyErr}。请重试` };
  return { ok: true, observed: `脚本/挂件已注入并运行（当前共 ${final.length} 字符，写入自检通过）。注意：若设置弹窗当前开着，请勿再点"保存生效"以免编辑器旧内容覆盖` };
}

async function runApi(action: Extract<AiAction, { type: 'api' }>): Promise<AiActionResult> {
  switch (action.name) {
    case 'getNodeList':
    case 'listNodes':
      return apiGetNodeList();
    case 'listProxies':
      return apiListProxies();
    case 'syncNode':
      return withTimeout(apiSyncNode(action.args || {}), API_TIMEOUT_MS, 'syncNode');
    case 'probeIpInfo':
      return withTimeout(apiProbeIpInfo(action.args || {}), API_TIMEOUT_MS, 'probeIpInfo');
    case 'addNodes':
      return withTimeout(apiAddNodes(action.args || {}), API_TIMEOUT_MS, 'addNodes');
    case 'removeNodes':
      return apiRemoveNodes(action.args || {});
    case 'listRecycleBin':
      return apiListRecycleBin();
    case 'restoreNodes':
      return apiRestoreNodes(action.args || {});
    case 'updateProxyPool':
      return withTimeout(apiUpdateProxyPool(action.args || {}), DEFAULT_TIMEOUT_MS, 'updateProxyPool');
    case 'updateNodes':
      return withTimeout(apiUpdateNodes(action.args || {}), API_TIMEOUT_MS, 'updateNodes');
    case 'clearNotifications':
      return apiClearNotifications();
    case 'inspectCustomAssets':
      return apiInspectCustomAssets(action.args || {});
    case 'setCustomStyle':
      return apiSetCustomStyle(action.args || {});
    case 'getCustomStyle': {
      const gateError = customAssetGateError();
      if (gateError || (customAssetReadGate && !customAssetGateAllows('kisama_custom_style'))) {
        return gateError || { ok: false, error: '资产探针未确认样式中存在目标，不要读取样式全文' };
      }
      const css = readCustom('kisama_custom_style');
      if (css.length <= 16000) return { ok: true, observed: css || '(空)' };
      return {
        ok: true,
        observed: `${css.slice(0, 12000)}\n\n…[中段省略 ${css.length - 14000} 字符]…\n\n${css.slice(-2000)}\n\n[样式共 ${css.length} 字符过长被折叠，局部修改请用 editCustomStyle 的 search/replace 定位]`,
      };
    }
    case 'editCustomStyle':
      return apiEditCustom(action.args || {}, 'kisama_custom_style', injectCustomStyle, '样式');
    case 'setCustomScript':
      return apiSetCustomScript(action.args || {});
    case 'getCustomScript': {
      const gateError = customAssetGateError();
      if (gateError || (customAssetReadGate && !customAssetGateAllows('kisama_custom_script'))) {
        return gateError || { ok: false, error: '资产探针未确认脚本中存在目标，不要读取脚本全文' };
      }
      const code = readCustom('kisama_custom_script');
      if (code.length <= 16000) return { ok: true, observed: code || '(空)' };
      return { ok: true, observed: `${code.slice(0, 12000)}\n\n…[中段省略]…\n\n${code.slice(-2000)}\n\n[共 ${code.length} 字符，局部修改请用 editCustomScript]` };
    }
    case 'editCustomScript':
      return apiEditCustom(action.args || {}, 'kisama_custom_script', injectCustomScript, '脚本');
    default:
      throw new Error(`未知的 api: ${action.name}（可用: ${KNOWN_API_NAMES.join('/')}）`);
  }
}

// ==================== 动作规范化 ====================
const KNOWN_API_NAMES = [
  'getNodeList', 'listNodes', 'listProxies', 'syncNode', 'probeIpInfo', 'addNodes', 'clearNotifications',
  'inspectCustomAssets', 'setCustomStyle', 'getCustomStyle', 'editCustomStyle', 'setCustomScript', 'getCustomScript', 'editCustomScript',
  'removeNodes', 'listRecycleBin', 'restoreNodes', 'updateProxyPool', 'updateNodes',
] as const;

/** 模型偶尔把 api 名直接写进 type 字段（如 {"type":"getCustomStyle"}），此处兜底改写为
 *  {"type":"api","name":...} —— 否则落进 default 分支报"未知动作类型"，白烧一轮往返。
 *  另：模型偶尔把 code/css 等参数写在动作顶层而非 args 内（args 变空对象导致"需要 args.code"
 *  连环失败），此处从顶层回收已知参数键。 */
const API_ARG_KEYS = ['code', 'css', 'search', 'replace', 'searchStart', 'searchEnd', 'all', 'merge', 'force', 'node', 'proxy', 'nodes', 'query', 'aliases', 'scope', 'add', 'remove', 'enabled', 'allSites'] as const;
export function normalizeAction(action: AiAction): AiAction {
  if (!action || typeof action !== 'object') return action;
  const raw = action as unknown as Record<string, any>;
  const t = raw?.type;
  if (t && t !== 'api' && (KNOWN_API_NAMES as readonly string[]).includes(t)) {
    return { type: 'api', name: t, args: raw.args ?? raw.params ?? {} } as AiAction;
  }
  if (t === 'api' && typeof raw?.name === 'string') {
    const hasArgs = raw.args && typeof raw.args === 'object' && Object.keys(raw.args).length > 0;
    if (!hasArgs) {
      const promoted: Record<string, any> = {};
      for (const k of API_ARG_KEYS) if (raw[k] !== undefined) promoted[k] = raw[k];
      if (Object.keys(promoted).length) return { ...action, args: promoted } as AiAction;
    }
  }
  return action;
}

// ==================== 单动作分发 ====================
async function runAction(action: AiAction): Promise<AiActionResult> {
  switch (action.type) {
    case 'click': {
      const el = await resolveTarget(action.target);
      if ((el as HTMLButtonElement).disabled) throw new Error('目标按钮处于禁用状态');
      flashElement(el);
      dispatchClick(el);
      return { ok: true };
    }
    case 'input': {
      const el = await resolveTarget(action.target);
      flashElement(el);
      setInputValue(el, action.value);
      return { ok: true };
    }
    case 'clear': {
      const el = await resolveTarget(action.target);
      flashElement(el);
      setInputValue(el, '');
      return { ok: true };
    }
    case 'read': {
      if (!action.target) throw new Error('read 需要 target');
      // read 是只读复核，多命中合法（如复核所有行的背景只需读任意一行）：
      // 命中多个时读第一个可见元素并在观察前缀注明总数；click/input 仍走严格单元素 resolveTarget
      let all: Element[] = [];
      try { all = Array.from(document.querySelectorAll(action.target)).filter(isVisible); } catch { /* 非法选择器交给 resolveTarget 统一报错 */ }
      if (all.length > 1) {
        return { ok: true, observed: `（选择器命中 ${all.length} 个元素，此处返回第 1 个）${readElement(all[0])}` };
      }
      const el = await resolveTarget(action.target);
      return { ok: true, observed: readElement(el) };
    }
    case 'navigate':
      return navigate(action);
    case 'theme': {
      const bridge = getAiBridge();
      if (!bridge) throw new Error('面板尚未完成初始化');
      bridge.setTheme(action.mode);
      return { ok: true, observed: `已切换到${action.mode === 'dark' ? '深色' : action.mode === 'auto' ? '自动' : '浅色'}模式` };
    }
    case 'wait': {
      await abortableSleep(Math.min(Math.max(action.ms ?? 600, 0), 3000));
      return { ok: true };
    }
    case 'answer': {
      // 回复动作：无副作用，正文由 UI 层从 plan 提取追加为助手消息（不在 trace 重复展示）
      if (!action.text?.trim()) throw new Error('answer 需要 text（给用户的完整答复）');
      return { ok: true };
    }
    case 'api':
      return runApi(action);
    default:
      throw new Error(`未知动作类型: ${(action as any)?.type}`);
  }
}

function actionTimeout(action: AiAction): number {
  if (action.type === 'api') return API_TIMEOUT_MS;
  if (action.type === 'navigate') return DEFAULT_TIMEOUT_MS + TARGET_WAIT_MS;
  return DEFAULT_TIMEOUT_MS;
}

/** trace 卡片用的单行动作描述 */
export function describeAction(action: AiAction): string {
  if (!action) return '(空动作)';
  const a = normalizeAction(action);
  if (a.desc) return a.desc;
  switch (a.type) {
    case 'click': return `点击 ${a.target}`;
    case 'input': return `输入 "${a.value.slice(0, 40)}" → ${a.target}`;
    case 'clear': return `清空 ${a.target}`;
    case 'navigate': {
      if (a.panel === 'node-panel') return `打开 ${a.node} 的 ${a.target}`;
      if (a.panel === 'settings') return `打开设置${a.tab ? ` → ${a.tab}` : ''}`;
      return `打开 ${a.panel}`;
    }
    case 'read': return `读取 ${a.target || '当前状态'}`;
    case 'theme': return `切换到${a.mode === 'dark' ? '深色' : a.mode === 'auto' ? '自动' : '浅色'}模式`;
    case 'wait': return `等待 ${a.ms ?? 600}ms`;
    case 'answer': return `💬 回复用户`;
    case 'api': {
      const args = JSON.stringify(a.args ?? {});
      return `调用 ${a.name}(${args.length > 120 ? args.slice(0, 120) + '…' : args})`;
    }
    default: return '未知动作';
  }
}

// ==================== 工具调用协议入口（函数调用模式） ====================
// 模型原生工具调用 → 这里把 工具名+参数 映射到既有 runAction/runApi 实现。
// 既有防线（resolveTarget 校验/敏感脱敏/防破坏拦截/写后自检/块删除）原样生效。

const UI_TOOL_BUILDERS: Record<string, (args: Record<string, any>) => AiAction> = {
  click: (a) => ({ type: 'click', target: String(a?.target ?? '') }),
  input: (a) => ({ type: 'input', target: String(a?.target ?? ''), value: String(a?.value ?? '') }),
  clear: (a) => ({ type: 'clear', target: String(a?.target ?? '') }),
  read: (a) => ({ type: 'read', target: String(a?.target ?? '') }),
  navigate: (a) => ({
    type: 'navigate',
    panel: String(a?.panel ?? '') as AiNavigatePanel,
    ...(a?.tab ? { tab: String(a.tab) } : {}),
    ...(a?.node ? { node: String(a.node) } : {}),
    ...(a?.target ? { target: String(a.target) } : {}),
  }),
  theme: (a) => ({ type: 'theme', mode: a?.mode === 'dark' ? 'dark' : a?.mode === 'auto' ? 'auto' : 'light' }),
  wait: (a) => ({ type: 'wait', ms: Math.min(Math.max(Number(a?.ms) || 600, 0), 3000) }),
};

/**
 * 执行一次工具调用（函数调用协议）。错误抛出由调用方捕获转为 {ok:false}；
 * 执行成功返回 AiActionResult（observed 供模型判断下一步）。
 */
export async function executeToolCall(name: string, args: Record<string, any>): Promise<AiActionResult> {
  if (aborted) throw new Error('已被用户停止');
  // 方案 B：节点远程工具（AgentClient 静态工具）——参数/节点/只读校验与结果摘要见 node-tools.ts
  if (isNodeToolName(name)) {
    return executeNodeToolCall(name, args || {});
  }
  const builder = UI_TOOL_BUILDERS[name];
  if (builder) return runAction(builder(args || {}));
  if ((KNOWN_API_NAMES as readonly string[]).includes(name)) {
    return runAction({ type: 'api', name, args: args || {} });
  }
  throw new Error(`未知工具: ${name}`);
}

// ==================== 计划执行主循环 ====================
/**
 * 顺序执行 AI 计划：步间延迟让用户看清 + 等 v-if 挂载；遇错即停（结果交第 2 轮修复）。
 * onResult 实时回传每步结果（供 trace 卡片渲染）。
 */
export async function executePlan(
  actions: AiAction[],
  onResult?: (index: number, step: AiActionResult, total: number) => void
): Promise<AiActionResult[]> {
  ensureFlashStyle();
  aborted = false;
  const total = Math.min(actions.length, MAX_PLAN_STEPS);
  const results: AiActionResult[] = [];

  for (let i = 0; i < total; i++) {
    const action = normalizeAction(actions[i]);
    if (aborted) {
      const r: AiActionResult = { ok: false, error: '已被用户停止' };
      results.push(r);
      onResult?.(i, r, total);
      break;
    }
    let result: AiActionResult;
    try {
      result = await withTimeout(runAction(action), actionTimeout(action), describeAction(action));
    } catch (e: any) {
      result = { ok: false, error: e?.message || String(e) };
    }
    results.push(result);
    onResult?.(i, result, total);
    if (!result.ok) break; // 遇错即停，交给第 2 轮修复
    if (action.type === 'answer') break; // 回复动作 = 计划终点
    if (i < total - 1) await abortableSleep(STEP_DELAY_MS);
  }
  return results;
}
