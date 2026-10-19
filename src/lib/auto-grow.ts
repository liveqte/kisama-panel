// src/lib/auto-grow.ts
// 📐 多行输入框按内容自适应高度（textareas / 预格式化块共用同一套量法）。
//
// 为什么要单独抽出来：这块逻辑在两个组件里都要用（全局任务中心、单节点任务管理），
// 而它是典型的「一处写错、到处都矮」的代码 —— 这里统一处理三件事：
//   1. 基线高度 = rows 对应的行数 × 行高 + 内边距 + 边框（从计算样式推导，不改 DOM）；
//   2. 内容未超基线 → 移除内联高度，交回 rows 呈现（空框保持紧凑）；
//   3. 内容超上限 → 停在 maxHeight 并内部滚动（长脚本不把整页顶走）。

/** 基线高度：按 rows 与计算样式推导，不触碰 DOM（避免先清空高度再量造成重排） */
export function editorBaseHeight(el: HTMLElement & { rows?: number }): number {
  const cs = getComputedStyle(el)
  const lineHeight = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.5
  const padding = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
  const border = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0)
  const rows = Number(el.rows) || 4
  return lineHeight * rows + padding + border
}

export interface GrowOptions {
  /** 最大高度（px）；超出后内部滚动 */
  maxHeight?: number
}

/**
 * 按内容调整元素高度。textarea 的 scrollHeight 恒为内容高度，与当前盒高无关，
 * 因此把高度临时压到 0 即可量出「内容需要多高」。
 */
export function growToContent(el: HTMLTextAreaElement | null, options: GrowOptions = {}): void {
  if (!el) return
  const maxHeight = options.maxHeight ?? 320
  el.style.height = '0px'
  const need = el.scrollHeight
  const base = editorBaseHeight(el)
  if (need <= base + 1) {
    el.style.height = ''
    el.style.overflowY = ''
    return
  }
  el.style.height = `${Math.min(need, maxHeight)}px`
  el.style.overflowY = need > maxHeight ? 'auto' : 'hidden'
  // 高度变化可能改变换行，用最终宽度再量一次收敛（幂等）
  const settled = el.scrollHeight
  if (settled > base + 1 && Math.abs(settled - need) > 1) {
    el.style.height = `${Math.min(settled, maxHeight)}px`
    el.style.overflowY = settled > maxHeight ? 'auto' : 'hidden'
  }
}
