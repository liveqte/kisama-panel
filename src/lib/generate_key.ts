// src/lib/generate_key.ts
import { secp256k1 } from '@noble/curves/secp256k1';
import { p256 } from '@noble/curves/nist.js';
import { b64ToBytes, bytesToB64, bytesToHex, hexToBytes } from './b64';

export interface ProxyKeys {
  controlEcdsaPrivate: string;
  agentEcdsaPublic: string;
  controlEciesPrivate: string;
  agentEciesPublic: string;
}

// 辅助函数：字节数组 → PEM 字符串（与原 exportToPem 输出格式完全一致）
function bytesToPem(bytes: Uint8Array, label: string): string {
  const b64 = bytesToB64(bytes);
  const pem = b64.match(/.{1,64}/g)?.join('\n') || b64;
  return `-----BEGIN ${label}-----\n${pem}\n-----END ${label}-----`;
}

// 辅助函数：P-256 公钥 → SPKI PEM（与 window.crypto.subtle.exportKey('spki') 完全一致）
function publicKeyToSpkiPem(pubUncompressed: Uint8Array): string {
  // pubUncompressed 必须是 65 字节（0x04 + x + y）
  const spkiDer = new Uint8Array([
    0x30, 0x59,                               // SEQUENCE
    0x30, 0x13,                               // algorithm SEQUENCE
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, // ecPublicKey OID
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, // prime256v1 OID
    0x03, 0x42, 0x00,                         // BIT STRING (uncompressed public key)
    ...pubUncompressed,
  ]);
  return bytesToPem(spkiDer, 'PUBLIC KEY');
}

// 辅助函数：P-256 私钥 + 公钥 → PKCS#8 PEM（与 window.crypto.subtle.exportKey('pkcs8') 完全一致）
function privateKeyToPkcs8Pem(privBytes: Uint8Array, pubUncompressed: Uint8Array): string {
  // inner ECPrivateKey（包含 publicKey，与 Web Crypto 导出完全一致）
  const bitString = new Uint8Array([0x03, 0x42, 0x00, ...pubUncompressed]);
  const innerContent = new Uint8Array([
    0x02, 0x01, 0x01,                       // version 1
    0x04, 0x20, ...privBytes,               // private key
    0xa0, 0x44, ...bitString,               // [0] BIT STRING publicKey
  ]);
  const innerDer = new Uint8Array([0x30, 0x6b, ...innerContent]);

  // PKCS#8 外层
  const pkcs8Content = new Uint8Array([
    0x02, 0x01, 0x00,                       // version 0
    0x30, 0x13,                             // algorithm
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
    0x04, 0x6d, ...innerDer,                // privateKey OCTET STRING
  ]);

  const pkcs8Der = new Uint8Array([0x30, 0x81, 0x85, ...pkcs8Content]);
  return bytesToPem(pkcs8Der, 'PRIVATE KEY');
}

export async function generateProxyKeys(): Promise<ProxyKeys> {
  // 1. 生成 ECDSA (P-256) - 使用 @noble/curves（纯 JS，无 subtle）
  const privBytes = p256.utils.randomPrivateKey();
  const pubUncompressed = p256.getPublicKey(privBytes, false); // uncompressed (65 bytes)

  const ecdsaPrivatePem = privateKeyToPkcs8Pem(privBytes, pubUncompressed);
  const ecdsaPublicPem = publicKeyToSpkiPem(pubUncompressed);

  // 2. 生成 ECIES (secp256k1) - 使用 @noble/curves
  const eciesPrivBytes = secp256k1.utils.randomPrivateKey();
  const eciesPubBytes = secp256k1.getPublicKey(eciesPrivBytes, true); // compressed

  return {
    controlEcdsaPrivate: ecdsaPrivatePem,
    agentEcdsaPublic: ecdsaPublicPem,
    controlEciesPrivate: bytesToHex(eciesPrivBytes),
    agentEciesPublic: bytesToB64(eciesPubBytes),
  };
}

// ============================================================================
// ✨ 新增扩展方法：手动填入私钥时全自动反向衍生公钥内核
// ============================================================================

/**
 * 💡 从填入的 ECDSA (P-256) 私钥中，安全换算出标准 SPKI 公钥 PEM
 * 输入兼容 64 位 hex 短格式标量（tempkey?format=short）与 PKCS#8 PEM
 */
export async function deriveEcdsaPublicKey(privateKeyPem: string): Promise<string> {
  // 0. 短格式直取：64 位 hex 标量（须先于 Base64 判定——hex 字符均为合法 base64 字符）
  const noPrefix = privateKeyPem.trim().replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) {
    const pubUncompressed = p256.getPublicKey(hexToBytes(noPrefix), false);
    return publicKeyToSpkiPem(pubUncompressed);
  }

  // 1. 剥离 PEM 头部外壳，提取纯 Base64 文本
  const b64 = privateKeyPem
    .replace(/-----\s*BEGIN[^-]*-----\s*/, '')
    .replace(/-----\s*END[^-]*-----\s*/, '')
    .replace(/\s/g, '');
  
  const derBytes = b64ToBytes(b64);

  // 2. 扫描标准 ASN.1 特征锚点序列：Version=1 (0x02 0x01 0x01) 紧跟 PrivateKey OctetString 头 (0x04 0x20)
  // 这是标准标量椭圆曲线私钥在 PKCS#8 / SEC1 嵌套中的通用足迹
  let privBytes: Uint8Array | null = null;
  for (let i = 0; i < derBytes.length - 37; i++) {
    if (
      derBytes[i] === 0x02 && 
      derBytes[i+1] === 0x01 && 
      derBytes[i+2] === 0x01 && 
      derBytes[i+3] === 0x04 && 
      derBytes[i+4] === 0x20
    ) {
      privBytes = derBytes.slice(i + 5, i + 5 + 32);
      break;
    }
  }

  if (!privBytes) {
    throw new Error('未能提取到合规的 32 字节 P-256 标量私钥特征块');
  }

  // 3. 换算未压缩公钥 (65字节) 并重新包装为标准 SPKI 公钥 PEM
  const pubUncompressed = p256.getPublicKey(privBytes, false);
  return publicKeyToSpkiPem(pubUncompressed);
}

/**
 * 💡 ECDSA P-256 公钥 → 33 字节压缩点 Base64 短格式（agent 0.5.8+ / 方式二/三/四与 Go/Java .env 同款）。
 * 输入兼容：SPKI PEM / 裸 DER Base64 / 65 字节非压缩点 / 33 字节压缩点 Base64。
 * 解析失败（非 P-256 公钥、乱码等）返回 ''，由调用方决定跳过注入或报错。
 * ⚠️ 本模块依赖 @noble/curves：热升级等非 UI 调用方请用动态 import，避免把密码学库打进首屏。
 */
export const ecdsaToShortPubkeyB64 = (raw: string | null | undefined): string => {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const b64 = (
    trimmed.includes('-----BEGIN')
      ? trimmed.replace(/-----\s*(BEGIN|END)[^-]*-----/g, '')
      : trimmed
  ).replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return '';
  let bytes: Uint8Array;
  try {
    bytes = b64ToBytes(b64);
  } catch {
    return '';
  }
  const isCompressedPrefix = (b: number | undefined) => b === 0x02 || b === 0x03;
  try {
    // 已是短格式：直接规范化 base64 输出
    if (bytes.length === 33 && isCompressedPrefix(bytes[0])) return bytesToB64(bytes);
    // SPKI DER / 裸 SEC1：非压缩点（0x04 + X + Y），压缩统一交给 @noble/curves
    if (bytes.length >= 65 && bytes[bytes.length - 65] === 0x04) {
      const point = p256.ProjectivePoint.fromHex(bytesToHex(bytes.subarray(bytes.length - 65)));
      return bytesToB64(point.toRawBytes(true));
    }
    // SPKI DER / 裸 SEC1：压缩点（0x02/0x03 + X）
    if (bytes.length >= 33 && isCompressedPrefix(bytes[bytes.length - 33])) {
      const point = p256.ProjectivePoint.fromHex(bytesToHex(bytes.subarray(bytes.length - 33)));
      return bytesToB64(point.toRawBytes(true));
    }
  } catch {
    // 非 P-256 曲线或非法点，交调用方兜底
  }
  return '';
};

/**
 * 💡 从填入的 32 字节 ECIES (secp256k1) Hex 字符串中，安全换算出压缩格式的公钥 Base64
 */
export async function deriveEciesPublicKey(privateKeyHex: string): Promise<string> {
  const cleanHex = privateKeyHex.trim();
  if (cleanHex.length !== 64) {
    throw new Error('ECIES 私钥长度有误，必须为 64 个十六进制字符（32 字节）');
  }

  // 1. 十六进制转换为字节数组
  const privBytes = new Uint8Array(
    cleanHex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
  );

  // 2. 计算压缩格式公钥字节（33字节）并转换为前端识别的 Base64 编码
  const eciesPubBytes = secp256k1.getPublicKey(privBytes, true);
  return bytesToB64(eciesPubBytes);
}