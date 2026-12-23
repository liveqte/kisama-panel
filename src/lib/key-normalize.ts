// src/lib/key-normalize.ts
/**
 * 密钥粘贴/复制净化工具
 * 浏览器复制多行文本时常带入多余空行、行尾空格或 \r\n，会破坏密钥格式。
 * 在展示层提供“干净复制”，在提交/保存层对所有密钥输入做归一化。
 *
 * ECDSA 归一化目标为 64 位 hex 短格式（agent 0.5.8 起/tempkey?format=short 同构，
 * 见 Kisama_agent docs/API.MD 第十四节）：PEM 约 250+ 字符且含换行，AI 转录易抄错，
 * 短格式单行纯 hex，且分享链接体积大幅下降。
 */

import { b64ToBytes, bytesToHex } from './b64';

// PEM (ECDSA/公钥等)：统一换行为 \n，清空空行与行尾空白，首尾去空
export const sanitizePem = (raw: string | null | undefined): string => {
  if (!raw) return '';
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .filter((line) => line.trim().length > 0)
    .join('\n')
    .trim();
};

/**
 * ECDSA P-256 私钥 → 64 位 hex 短格式标量
 * 输入兼容：64 位 hex / PKCS#8 PEM / SEC1 PEM（-----BEGIN EC PRIVATE KEY-----）/ 裸 Base64 DER。
 * PEM/DER 用严格 ASN.1 锚点 `02 01 01 04 20`（version=1 紧跟 OCTET STRING(32)，
 * 是椭圆曲线私钥在 PKCS#8 / SEC1 嵌套中的通用足迹）提取标量；
 * SPKI 公钥等无该足迹的输入解析失败返回 ''，由调用方回退原格式。
 */
export const ecdsaToShortHex = (raw: string | null | undefined): string => {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // 短格式直取：归一小写（须先于 Base64 判定——hex 字符均为合法 base64 字符）
  const noPrefix = trimmed.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) return noPrefix.toLowerCase();
  // PEM / 裸 Base64 DER：剥壳解出 DER 后按锚点提取 32 字节标量
  const b64 = (
    trimmed.includes('-----BEGIN')
      ? trimmed.replace(/-----\s*(BEGIN|END)[^-]*-----/g, '')
      : trimmed
  ).replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return '';
  let der: Uint8Array;
  try {
    der = b64ToBytes(b64);
  } catch {
    return '';
  }
  for (let i = 0; i + 37 <= der.length; i++) {
    if (
      der[i] === 0x02 && der[i + 1] === 0x01 && der[i + 2] === 0x01 &&
      der[i + 3] === 0x04 && der[i + 4] === 0x20
    ) {
      return bytesToHex(der.slice(i + 5, i + 37));
    }
  }
  return '';
};

/**
 * 按密钥类型清洗：
 * - 'ecies'：64 位 hex，允许粘贴时混入换行/空格，一律剔除；可选的 0x/0X 前缀也去掉
 *   （统一成 64 位 hex，便于存储/分享链接与出站脱敏模式命中的格式一致）
 * - 'ecdsa'：优先归一为 64 位 hex 短格式（PEM 自动转换）；公钥 PEM、畸形输入等
 *   解析失败时回退 PEM 净化，交由 validatePemKey 给出明确错误
 */
export const sanitizeKeyInput = (
  raw: string | null | undefined,
  type: 'ecdsa' | 'ecies'
): string => {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (type === 'ecies') return trimmed.replace(/\s+/g, '').replace(/^0x/i, '');
  return ecdsaToShortHex(trimmed) || sanitizePem(trimmed);
};
