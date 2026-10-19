// src/lib/b64.ts
// base64 / bytes / hex / text 编解码工具（全项目唯一实现）
// 原先散落在 agent-client.ts、noise.ts、generate_key.ts、AgentDownload.vue、webdav.ts 等六处手写循环

/** base64 → Uint8Array（容忍空白符；出现非 base64 字符时抛错） */
export function b64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new Error(`私钥包含非法字符。前20字符: ${cleaned.slice(0, 20)}`);
  }
  return new Uint8Array(atob(cleaned).split('').map(c => c.charCodeAt(0)));
}

/** Uint8Array → base64（分块拼接，避免大数组触发 String.fromCharCode 栈溢出） */
export function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

/** base64 → Uint8Array（带上下文错误信息的宽松包装） */
export function base64ToUint8Array(base64: string, errMsg = 'Base64 解码失败，请检查密钥格式'): Uint8Array {
  try {
    return b64ToBytes(base64);
  } catch (err) {
    throw new Error(`${errMsg}: ${err}`);
  }
}

/** bytes → 小写 hex */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** hex → Uint8Array（容忍 0x 前缀与空白符；长度为奇数或含非 hex 字符时抛错） */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, '').replace(/\s/g, '');
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error(`非法 hex 字符串，长度: ${clean.length}`);
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
