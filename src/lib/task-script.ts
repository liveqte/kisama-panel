// src/lib/task-script.ts
// 📄 任务脚本在列表里的折叠规则（纯函数，便于单测与复用）。
//
// 只在展示层截断：任务真实内容（发送给节点的那份）永远是完整的，
// 展开/收起是纯前端状态，不写回、不触发保存。

/** 统一换行并切分成行 */
export function splitScriptLines(text: string): string[] {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n')
}

/**
 * 有效行数：忽略末尾空行（脚本常以 \n 结尾，不该因此多算一行「还有 N 行」）。
 * 空脚本按 1 行处理，避免出现「0 行」。
 */
export function countScriptLines(text: string): number {
  const lines = splitScriptLines(text)
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  return Math.max(end, 1)
}

/** 折叠时展示的前 N 行 */
export function previewScript(text: string, maxLines = 3): string {
  return splitScriptLines(text).slice(0, Math.max(maxLines, 0)).join('\n')
}

/** 折叠时被藏起来的行数（0 表示无需展开按钮） */
export function hiddenScriptLines(text: string, maxLines = 3): number {
  return Math.max(countScriptLines(text) - Math.max(maxLines, 0), 0)
}

/** 是否需要「展开」按钮 */
export function needsExpand(text: string, maxLines = 3): boolean {
  return hiddenScriptLines(text, maxLines) > 0
}
