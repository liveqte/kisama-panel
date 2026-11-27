// src/lib/clipboard.ts
// 剪贴板写入与 OSC 52 解码工具：面板首次收敛出的统一剪贴板能力。
// 背景：TUI 程序（opencode/vim/tmux 等）在终端里"复制"走 OSC 52 转义序列
// （ESC ] 52 ; Pc ; <base64> ST），xterm 5.3 默认不处理、静默丢弃，导致
// TUI 自报「已复制」而真实剪贴板为空。此处提供带降级的写入函数供
// Terminal2 的 OSC 52 handler 及后续其他组件复用。

/**
 * 把文本写入系统剪贴板，返回是否真实成功（不弹任何提示，由调用方决定反馈）。
 *
 * 链路：navigator.clipboard.writeText（仅安全上下文可用，HTTP 部署下为 undefined）
 *   → 降级隐藏 textarea + document.execCommand('copy')
 *   （与 ArgoTunnel.copyProxyLink / NodeForm.handleCopyShareLink 同款口径）。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 安全上下文受限（HTTP 页面/内嵌浏览器/权限拒绝）→ execCommand 兜底
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * 解析 OSC 52 数据段（即序列 `OSC 52 ;` 与终止符之间的内容）。
 *
 * - 含 `?`：剪贴板**读取**请求（如 `c;?`）。出于安全不回读剪贴板，返回 null
 *   （base64 字母表不含 ?，此判定不会误伤写请求）。
 * - Pc/Pd 形态兼容三种：`c;<base64>`（标准）、`;<base64>`（Pc 省略）、
 *   裸 `<base64>`（个别 TUI 非 standard 省略 Pc 与分号）。base64 字母表
 *   不含 `;`，按首个分号切分安全。
 * - 解码：base64 → Uint8Array → TextDecoder UTF-8（选区含中文等多字节内容
 *   必须走字节级解码，直接 atob 会乱码）。
 * - 非法输入返回 null，调用方静默消费即可。
 */
export function decodeOsc52Payload(data: string): string | null {
  if (!data || data.includes('?')) return null;

  const sep = data.indexOf(';');
  const payload = (sep === -1 ? data : data.slice(sep + 1)).trim();
  if (!payload) return null;

  try {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}
