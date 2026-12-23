// src/lib/ai/snapshot.ts
// AI 助手的眼（动态部分）：把当前页面状态序列化为紧凑文本喂给模型。
// 🔒 隐私主防线：敏感字段（type=password 或锚点/占位符命中敏感词）只输出"已填写"布尔，
//    值永远不会进入快照 —— 数据不进上下文，就发不出去。

import { useNodes } from '../../composables/useNodes';
import { useNotificationCenter } from '../../composables/useNotificationCenter';
import { readProxyConfig } from '../proxy-health';
import { SENSITIVE_RE } from './types';

const MAX_ELEMENTS = 100;
const AI_OWNED_IDS = new Set(['kisama-ai-panel', 'kisama-ai-bubble', 'kisama-injected-widgets']);

function isSensitive(el: Element): boolean {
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

function visible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const s = getComputedStyle(el);
  return s.visibility !== 'hidden' && s.display !== 'none' && s.pointerEvents !== 'none';
}

/** 当前打开的弹层摘要（确认框/抽屉/模态的标题 + 设置激活 tab） */
function openLayersDigest(): string[] {
  const layers: string[] = [];
  document.querySelectorAll('.dialog-overlay').forEach(ov => {
    const title = ov.querySelector('.dialog-header h3')?.textContent?.trim();
    layers.push(`确认框[${title || '未命名'}]`);
  });
  document.querySelectorAll('.modal-overlay').forEach(ov => {
    const title = ov.querySelector('.modal-header h3')?.textContent?.trim()
      || ov.querySelector('.tab-btn.active')?.textContent?.trim();
    layers.push(`模态[${title || '未命名'}]`);
  });
  document.querySelectorAll('.nc-drawer').forEach(() => layers.push('通知中心抽屉'));
  document.querySelectorAll('.rb-drawer').forEach(() => layers.push('回收站抽屉'));
  return layers;
}

/** 悬浮元素遮挡检测：data-ai-id 的 fixed/absolute 元素与可交互控件的几何冲突。
 *  两级信号：中心被盖 = 控件实际不可点击（严重）；显著相交（两维均 >6px）= 视觉遮挡（如部分盖住按钮）。
 *  这类"改了 CSS 但没修对"的结果只有几何检测能兜住。
 *  独立导出：AiAssistant 收尾时用它做确定性"任务未达成"判定 */
export function layoutConflictDigest(): string[] {
  const floats = Array.from(document.querySelectorAll('[data-ai-id]')).filter(el => {
    if (AI_OWNED_IDS.has(el.closest('[id]')?.id || '')) return false;
    if (el.closest('#kisama-ai-assistant')) return false;
    const s = getComputedStyle(el);
    return (s.position === 'fixed' || s.position === 'absolute') && visible(el);
  });
  if (!floats.length) return [];
  const interactives = Array.from(document.querySelectorAll('button, [role="button"], input, select, textarea, a[href]'))
    .filter(el => !floats.includes(el) && !el.closest('#kisama-ai-assistant') && visible(el));
  const nameOf = (el: Element) => {
    const id = el.getAttribute('data-ai-id');
    const cls = String(el.getAttribute('class') || '').split(/\s+/)[0];
    return id ? `[${id}]` : `<${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}>`;
  };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of floats) {
    const fr = f.getBoundingClientRect();
    for (const c of interactives) {
      const cr = c.getBoundingClientRect();
      const ix = Math.min(fr.right, cr.right) - Math.max(fr.left, cr.left);
      const iy = Math.min(fr.bottom, cr.bottom) - Math.max(fr.top, cr.top);
      if (ix <= 6 || iy <= 6) continue;
      const key = `${nameOf(f)}→${nameOf(c)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
      const centerCovered = cx >= fr.left && cx <= fr.right && cy >= fr.top && cy <= fr.top + fr.height
        && (() => { const t = document.elementFromPoint(cx, cy); return !!t && (f === t || f.contains(t)); })();
      out.push(`⚠️ 悬浮元素 ${nameOf(f)} ${centerCovered ? '遮挡' : '相交'} ${nameOf(c)}（${Math.round(ix)}×${Math.round(iy)}px）${centerCovered ? '，后者无法点击' : '，视觉上挡住了后者'}`);
    }
  }
  return out;
}

function elementLine(el: Element): string | null {
  const tag = el.tagName.toLowerCase();
  const inNodeCtx = el.closest('[data-ai-node]')?.getAttribute('data-ai-node');
  const itemCtx = el.closest('[data-ai-item]');
  const itemLabel = itemCtx?.getAttribute('data-ai-label');
  // 列表条目上下文（通知/回收站/文件列表）：@i序号(文本标签) —— 定位用 [data-ai-item="序号"] 收窄
  const ctx = inNodeCtx
    ? `@${inNodeCtx} `
    : itemCtx
      ? `@i${itemCtx.getAttribute('data-ai-item')}${itemLabel ? `(${itemLabel.slice(0, 16)})` : ''} `
      : '';
  const aiId = el.getAttribute('data-ai-id');
  const sel = aiId ? `${tag}[data-ai-id="${aiId}"]` : tag;
  const parts: string[] = [`${ctx}${sel}`];

  // 关键 class（截断）—— 供模型推断样式选择器（如 .rb-fab）
  const cls = el.getAttribute('class');
  if (cls) parts.push(`class=${cls.split(/\s+/).slice(0, 2).join('.').slice(0, 40)}`);

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const type = el instanceof HTMLTextAreaElement ? 'textarea' : (el.type || 'text');
    if (type !== 'text') parts.push(`type=${type}`);
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      parts.push(el.checked ? '☑' : '☐');
    } else if (isSensitive(el)) {
      parts.push(el.value ? 'val=<已填写>' : 'val=<空>');
    } else if (el.value) {
      parts.push(el.value.length > 60 ? `val=<${el.value.length}字符>` : `val="${el.value}"`);
    }
    const ph = el.getAttribute('placeholder');
    if (ph) parts.push(`ph="${ph.slice(0, 30)}"`);
  } else if (el instanceof HTMLSelectElement) {
    parts.push(`val="${el.value}"`);
  }

  if ((el as HTMLButtonElement).disabled) parts.push('disabled');

  const text = (el.textContent || '').trim();
  const title = el.getAttribute('title') || el.getAttribute('aria-label') || '';
  const label = text.slice(0, 24) || title.slice(0, 24);
  if (label) parts.push(`"${label}"`);

  return parts.join(' ');
}

/** 当前状态 + 可见可交互元素 → 紧凑文本（约 1~2k tokens） */
export function buildSnapshot(): string {
  const { nodes, onlineCount } = useNodes();
  const { toastHistory, announcements } = useNotificationCenter();
  const proxyCfg = readProxyConfig();
  const theme = document.documentElement.getAttribute('data-theme') || 'light';

  const state: string[] = [
    `主题:${theme}`,
    `节点:${nodes.value.length}(在线${onlineCount.value})`,
    `通知:${toastHistory.value.length + announcements.value.length}条`,
  ];
  const styleLen = (localStorage.getItem('kisama_custom_style') || '').length;
  state.push(styleLen > 0 ? `自定义样式:${styleLen}字符(可用getCustomStyle读取)` : '自定义样式:无');
  if (proxyCfg?.enabled && proxyCfg.domains?.length) {
    state.push(`中转池:${proxyCfg.healthyDomains?.length || proxyCfg.domains.length}绿/${proxyCfg.domains.length}`);
  } else {
    state.push('中转池:未启用');
  }
  const layers = openLayersDigest();
  state.push(layers.length ? `打开:${layers.join(',')}` : '打开:无');
  const occluded = layoutConflictDigest();
  state.push(occluded.length ? `布局冲突:${occluded.join('；')}` : '布局冲突:无');

  // 收集可见可交互元素；弹层内元素优先（AI 多数操作发生在模态里）
  const selector = 'button, input, textarea, select, a[href], [role="button"]';
  const all = Array.from(document.querySelectorAll(selector)).filter(el => {
    if (AI_OWNED_IDS.has(el.closest('[id]')?.id || '')) return false;
    if (el.closest('#kisama-ai-assistant')) return false;
    return visible(el);
  });
  const overlaySel = '.dialog-overlay, .modal-overlay, .nc-drawer, .rb-drawer';
  all.sort((a, b) => Number(!!a.closest(overlaySel)) * -1 + Number(!!b.closest(overlaySel)));
  const picked = all.slice(0, MAX_ELEMENTS);

  const lines = picked.map(elementLine).filter(Boolean);
  return `[当前状态] ${state.join(' | ')}\n[可见控件${all.length > picked.length ? `，仅前${picked.length}个` : ''}]\n${lines.join('\n')}`;
}
