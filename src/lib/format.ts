// src/lib/format.ts
// 📐 通用格式化工具（原先 FileManager 与 NodePreview 各持一份 formatBytes）

// 🧮 二进制单位阶梯（1 KB = 1024 B），覆盖到 YB：K8s 等容器的 `none` 根挂载经 df 报出
// 8.0E（8 EiB），旧阶梯只到 TB，索引越界取到 undefined，面板会显示成「8 undefined」。
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];

/** 字节数人性化展示：0 → '0 B'，1536 → '1.5 KB'，8 EiB → '8 EB'；
 *  缺失/非法/负数按 '0 B' 兜底（旧代理缺 disk_total 时不再拼出 'undefined' 之类脏值） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), BYTE_UNITS.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + BYTE_UNITS[i];
}
