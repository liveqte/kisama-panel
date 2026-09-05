// src/lib/format.ts
// 📐 通用格式化工具（原先 FileManager 与 NodePreview 各持一份 formatBytes）

/** 字节数人性化展示：0 → '0 B'，1536 → '1.5 KB' */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
