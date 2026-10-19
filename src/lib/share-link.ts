// src/lib/share-link.ts
/**
 * 🔗 Kisama 分享链接：探针节点 / WebDAV 登录 的生成与解析
 *
 * 格式（全查询参数式，所有值统一 encodeURIComponent，域名承载任意形态——
 * 普通域名、带端口、shz.al/~xxx 动态域名、https://x.cc#aa.bb PHP 反代格式）：
 *   kisama://node?domain=...&name=...&ecdsaprikey=...&eciesprikey=...&forcenoise=1&incognito=0&relay=force
 *   kisama://dav?server=...&user=...&pass=...&base=...&proxy=...
 *
 * 密钥编码：ecdsaprikey 一律 64 位 hex 短格式标量（tempkey?format=short 同构，
 * 相比 PEM 大幅缩短链接）；eciesprikey 本就是 64 位 hex。生成与解析两侧均做
 * 归一化：PEM 输入自动转换，旧 PEM 链接粘贴导入即收敛为短格式。
 *
 * 省值规则（让链接尽量短）：forcenoise 仅 true 写入；incognito 仅 false 写入（默认 true）；
 * relay 仅 force/direct 写入；各可选参数为空不写入。
 *
 * 编解码说明：手写 percent 编解码而非 URLSearchParams——后者会把裸露的 `+` 解码成空格，
 * 会静默破坏 PEM base64 中的 `+` 字符；生成侧 encodeURIComponent 会把 `+` 编为 %2B，
 * 两侧对称无歧义。
 */

import type { NodeRelayMode } from '../types';
import { ecdsaToShortHex } from './key-normalize';

/** ECDSA 密钥归一为 64 位 hex 短格式；转换失败保留原值（不静默丢钥，交由校验层报错） */
const toShortEcdsa = (raw?: string): string | undefined =>
  raw ? (ecdsaToShortHex(raw) || raw) : undefined;

/** 探针节点分享链接载荷（字段与 NodeFormData 对应） */
export interface NodeSharePayload {
  name?: string;
  domain: string;
  ecdsaPrivateKey?: string;
  eciesPrivateKey?: string;
  forceNoiseWss?: boolean;
  incognitoMode?: boolean;
  relayMode?: NodeRelayMode;
}

/** WebDAV 登录分享链接载荷（字段与 WebDavOptions 对应） */
export interface WebDavSharePayload {
  serverUrl: string;
  username?: string;
  password?: string;
  basePath?: string;
  proxyDomain?: string;
}

export type ShareLinkKind = 'node' | 'dav';

const KIND_NODE = 'node';
const KIND_DAV = 'dav';

// 从任意粘贴文本中提取 kisama:// 链接（容忍前后混有聊天文字/换行/引号）
const SHARE_URL_RE = /kisama:\/\/[^\s'"<>]+/i;

interface ExtractedShare {
  kind: ShareLinkKind;
  params: Map<string, string>;
}

/** 手写 percent 解码 query：仅 decodeURIComponent，不做 `+`→空格转换 */
const parseQuery = (query: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq === -1 ? pair : pair.slice(0, eq);
    const v = eq === -1 ? '' : pair.slice(eq + 1);
    try {
      map.set(decodeURIComponent(k).toLowerCase(), decodeURIComponent(v));
    } catch {
      // 单个键值解码失败跳过，不影响其余字段
    }
  }
  return map;
};

/** 提取并粗解析分享链接；host 段（:// 与 ? 之间）判别类型 node / dav */
function extractShare(text: string): ExtractedShare | null {
  if (!text) return null;
  const m = text.match(SHARE_URL_RE);
  if (!m) return null;
  // 剥离随聊天文本带入的尾部杂质：链接所有值均为 percent 编码（纯 ASCII），
  // 合法链接绝不会以非 ASCII 字符（中文等）结尾，先剥非 ASCII 后缀再剥 ASCII 标点
  const raw = m[0].replace(/[^\x20-\x7E]+$/g, '').replace(/[.,;:!?、。！？；："'）)]+$/, '');
  const qIndex = raw.indexOf('?');
  const kind = (qIndex === -1 ? raw.slice(9) : raw.slice(9, qIndex)).toLowerCase();
  if (kind !== KIND_NODE && kind !== KIND_DAV) return null;
  return { kind, params: parseQuery(qIndex === -1 ? '' : raw.slice(qIndex + 1)) };
}

const getStr = (params: Map<string, string>, key: string): string | undefined => {
  const v = params.get(key)?.trim();
  return v || undefined;
};

const getBool = (params: Map<string, string>, key: string): boolean | undefined => {
  const v = params.get(key);
  if (v === undefined) return undefined;
  return v === '1' || v.toLowerCase() === 'true';
};

type QueryField = [string, string | number | boolean | undefined];

/** 组装 query：空值跳过，其余 encodeURIComponent */
const buildQuery = (fields: QueryField[]): string =>
  fields
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

/** 生成探针节点分享链接（ecdsaprikey 自动归一为 64 位 hex 短格式） */
export function buildNodeShareLink(input: NodeSharePayload): string {
  const query = buildQuery([
    ['domain', input.domain.trim()],
    ['name', input.name?.trim()],
    ['ecdsaprikey', toShortEcdsa(input.ecdsaPrivateKey)],
    ['eciesprikey', input.eciesPrivateKey],
    ...(input.forceNoiseWss ? ([['forcenoise', 1]] as QueryField[]) : []),
    ...(input.incognitoMode === false ? ([['incognito', 0]] as QueryField[]) : []),
    ...(input.relayMode === 'force' || input.relayMode === 'direct'
      ? ([['relay', input.relayMode]] as QueryField[])
      : []),
  ]);
  return `kisama://${KIND_NODE}${query ? `?${query}` : ''}`;
}

/** 解析探针节点分享链接（可传入混有其他文本的粘贴内容）；类型不符或缺 domain 返回 null。
 *  ecdsaprikey 自动归一为 64 位 hex 短格式——旧 PEM 链接粘贴导入即收敛为短格式。 */
export function parseNodeShareLink(text: string): NodeSharePayload | null {
  const extracted = extractShare(text);
  if (!extracted || extracted.kind !== KIND_NODE) return null;
  const domain = getStr(extracted.params, 'domain');
  if (!domain) return null;
  const relay = getStr(extracted.params, 'relay');
  return {
    domain,
    name: getStr(extracted.params, 'name'),
    ecdsaPrivateKey: toShortEcdsa(getStr(extracted.params, 'ecdsaprikey')),
    eciesPrivateKey: getStr(extracted.params, 'eciesprikey'),
    forceNoiseWss: getBool(extracted.params, 'forcenoise'),
    incognitoMode: getBool(extracted.params, 'incognito'),
    relayMode: relay === 'force' || relay === 'direct' ? relay : undefined,
  };
}

/** 生成 WebDAV 登录分享链接 */
export function buildWebDavShareLink(input: WebDavSharePayload): string {
  const query = buildQuery([
    ['server', input.serverUrl.trim()],
    ['user', input.username?.trim()],
    ['pass', input.password],
    ['base', input.basePath?.trim()],
    ['proxy', input.proxyDomain?.trim()],
  ]);
  return `kisama://${KIND_DAV}${query ? `?${query}` : ''}`;
}

/** 解析 WebDAV 登录分享链接；类型不符或缺 server / 非 http(s) 返回 null */
export function parseWebDavShareLink(text: string): WebDavSharePayload | null {
  const extracted = extractShare(text);
  if (!extracted || extracted.kind !== KIND_DAV) return null;
  const serverUrl = getStr(extracted.params, 'server');
  if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) return null;
  return {
    serverUrl,
    username: getStr(extracted.params, 'user'),
    password: getStr(extracted.params, 'pass'),
    basePath: getStr(extracted.params, 'base'),
    proxyDomain: getStr(extracted.params, 'proxy'),
  };
}
