// src/lib/agent-source.ts
// 📦 Agent 源码分发统一模块：仓库常量、最新 release tag 拉取、
//    公钥/环境变量文件头注入，全项目唯一实现
//    （原先在 AgentDownload.vue / update.ts / AiPrompt.vue 三处各有一份）

/** Agent 仓库（GitHub） */
export const AGENT_REPO = 'liveqte/Kisama_agent';

/**
 * 拉取仓库最新 release 的 tag 名称；无正式 Release 时返回 '0.5.0'。
 * 网络失败不抛错，由调用方决定兜底策略（多数场景直接用 '0.5.0' 分支兜底）
 */
export async function fetchLatestReleaseTagOrMain(repo: string = AGENT_REPO): Promise<string> {
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`);
    const data = await response.json();
    return data.tag_name || '0.5.0';
  } catch {
    return '0.5.0'; // 兜底策略
  }
}

/** 严格版：网络失败/非 2xx 抛错（升级执行器需要感知失败并中止流程） */
export async function fetchLatestReleaseTag(repo: string = AGENT_REPO): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`);
  if (!res.ok) throw new Error(`GitHub API Error: ${res.status}`);
  const data = await res.json();
  return data.tag_name || '0.5.0';
}

/** 版本渠道：正式版最新 / 预发布最新 / 手动指定 tag 或分支 */
export type AgentReleaseChannel = 'latest' | 'prerelease' | 'custom';

export interface AgentReleaseInfo {
  tag: string;
  name: string;
  prerelease: boolean;
}

/** 拉取 releases 列表（含预发布，剔除草稿），顺序即 GitHub 返回的新→旧；失败抛错 */
export async function fetchReleaseList(repo: string = AGENT_REPO, perPage = 30): Promise<AgentReleaseInfo[]> {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=${perPage}`, {
    headers: { Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) throw new Error(`GitHub API Error: ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data
    .filter((r: any) => !r.draft && r.tag_name)
    .map((r: any) => ({ tag: r.tag_name, name: r.name || r.tag_name, prerelease: !!r.prerelease }));
}

/** GitHub 加速方式：jsdelivr 走 CDN 改写，prefix 走 ghproxy 前缀拼接 */
export type GhAcceleratorKind = 'jsdelivr' | 'prefix';

export interface GhAccelerator {
  id: string;
  label: string;
  kind: GhAcceleratorKind;
  base: string;
}

/** 加速节点表；prefix 类为公共 ghproxy，可用性会变动，失效可改用自定义前缀 */
export const GH_ACCELERATORS: readonly GhAccelerator[] = [
  { id: 'jsdelivr', label: 'jsDelivr CDN（≤10MB，Java jar 不适用）', kind: 'jsdelivr', base: 'https://cdn.jsdelivr.net/gh' },
  { id: 'ghfast', label: 'ghfast.top', kind: 'prefix', base: 'https://ghfast.top' },
  { id: 'gh-proxy', label: 'gh-proxy.com', kind: 'prefix', base: 'https://gh-proxy.com' },
  { id: 'ghproxy.net', label: 'ghproxy.net', kind: 'prefix', base: 'https://ghproxy.net' },
  { id: 'gh.llkk', label: 'gh.llkk.cc', kind: 'prefix', base: 'https://gh.llkk.cc' },
  { id: 'custom', label: '自定义前缀…', kind: 'prefix', base: '' }
];

const RAW_URL_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;

/** raw 直链 → 加速地址；acc 为空或 base 为空即保持直连 */
export function applyAccelerator(rawUrl: string, acc: Pick<GhAccelerator, 'kind' | 'base'> | null): string {
  const base = (acc?.base ?? '').trim().replace(/\/+$/, '');
  if (!acc || !base) return rawUrl;
  if (acc.kind === 'jsdelivr') {
    const m = rawUrl.match(RAW_URL_RE);
    if (m) return `${base}/${m[1]}/${m[2]}@${m[3]}/${m[4]}`;
  }
  return `${base}/${rawUrl}`;
}

// ============ 公钥注入（文件头环境变量，不依赖混淆后的源码文本） ============
//
// 为什么不再匹配占位符：js 经 javascript-obfuscator（标识符改名 + 字符串数组 base64）、
// py 经 tools/obfuscator.py（所有字符串转 codecs.decode('\uXXXX', 'unicode_escape')），
// 源码表面形态会随混淆器版本/配置变化；而 js/py 的配置读取链均为
// 「环境变量 → keys/ 文件 → 默认值」，在文件头写入环境变量即可命中最高优先级，
// 位置恒定（shebang 之后 / 文件顶部），与混淆结果完全解耦。

/** 注入条目（公钥、KMODE、KSTORE 共用） */
export type PersistEnvEntry = { key: string; value: string };

/** 公钥环境变量键：五端统一读取名 */
export const PUBKEY_ENV_KEYS = {
  ECDSA: 'ECDSA_PUBKEY',
  ECIES: 'ECIES_PUBKEY'
} as const;

/**
 * 构造公钥注入条目（与 KMODE/KSTORE 条目合并后交给文件头注入器）。
 * 调用方须传入已归一化的 ECDSA 33 字节压缩点 Base64 短格式（见 generate_key.ts 的
 * ecdsaToShortPubkeyB64；与方式二/三/四、Go/Java .env 完全一致），这里不再写 PEM。
 * 空值省略对应条目，避免写入空环境变量反而压掉 agent 的 keys/ 文件回退链。
 */
export function buildPubkeyEnvEntries(ecdsaShortB64: string, eciesPublicKey: string): PersistEnvEntry[] {
  const ecdsa = (ecdsaShortB64 || '').trim();
  const ecies = (eciesPublicKey || '').trim();
  const entries: PersistEnvEntry[] = [];
  if (ecdsa) entries.push({ key: PUBKEY_ENV_KEYS.ECDSA, value: ecdsa });
  if (ecies) entries.push({ key: PUBKEY_ENV_KEYS.ECIES, value: ecies });
  return entries;
}

// ============ KMODE+KSTORE 环境变量注入/提取（部署定制包与热升级共用） ============

/** 注入集涉及的键白名单：提取原文件头时按此过滤，agent 体内对同名键的读写不会命中完整行格式
 *  （KMODE 家族含 KMODE=3 hub 键：KHUB/KNAME/KHUB_PORTS/KHUB_GROUP——KNAME 与模式2 shz.al 共用，
 *   KHUB_GROUP 为 agent 0.6.10 起的 hub 注册节点分组）。
 *  公钥键（ECDSA_PUBKEY/ECIES_PUBKEY）刻意不在白名单：热升级始终用控制端当前公钥重新注入，
 *  避免旧公钥被原样保留导致换钥后节点失联。 */
export const PERSIST_ENV_KEYS: readonly string[] = ['KMODE', 'KPATH', 'KNAME', 'KNAME_KEY', 'KHUB', 'KHUB_PORTS', 'KHUB_GROUP', 'KSTORE_KEY', 'KSTORE'];

/** KSTORE_KEY 校验：64 位 hex 或解码后恰 32 字节的 std base64（口径对齐 agent 端，fail-closed） */
export function isValidKstoreKey(v: string): boolean {
  if (/^[0-9a-fA-F]{64}$/.test(v)) return true;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false;
  try { return atob(v).length === 32; } catch { return false; }
}

// 注入行均由 JSON.stringify 生成双引号字面量，提取按同构解析（支持 \" 与 \\ 转义）
const JSON_STR_RE = '"(?:[^"\\\\]|\\\\.)*"';
// 整行形态校验：JS 注入器把多条赋值拼接在同一行（join('')），PY 每条独占一行；
// 要求整行仅由赋值语句构成，agent 体内夹杂其他代码的同名键读写不会命中
const JS_ENV_LINE_RE = new RegExp(`^[\\t ]*(?:process\\.env\\[${JSON_STR_RE}\\]\\s*=\\s*${JSON_STR_RE}\\s*;?[\\t ]*)+$`);
const PY_ENV_LINE_RE = new RegExp(`^[\\t ]*(?:_os\\.environ\\[${JSON_STR_RE}\\]\\s*=\\s*${JSON_STR_RE}\\s*;?[\\t ]*)+$`);
// 行内逐对提取（键, 值）
const ENV_PAIR_RE = new RegExp(`(?:process\\.env|_os\\.environ)\\[(${JSON_STR_RE})\\]\\s*=\\s*(${JSON_STR_RE})\\s*;?`, 'g');

/**
 * 从原主文件的文件头文本中提取历史部署注入的 KMODE/KSTORE 环境变量条目（热升级保留原端点配置）。
 * 只认上述两个注入器的行格式且键名限定白名单；顺序保持文件中出现顺序，重复键取首次出现。
 */
export function extractPersistEnvEntries(headerText: string): PersistEnvEntry[] {
  const entries: PersistEnvEntry[] = [];
  const seen = new Set<string>();
  for (const line of headerText.split('\n')) {
    if (!JS_ENV_LINE_RE.test(line) && !PY_ENV_LINE_RE.test(line)) continue;
    ENV_PAIR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ENV_PAIR_RE.exec(line))) {
      try {
        const key = JSON.parse(m[1]!) as string;
        if (!seen.has(key) && PERSIST_ENV_KEYS.includes(key)) {
          seen.add(key);
          entries.push({ key, value: JSON.parse(m[2]!) as string });
        }
      } catch { /* 字面量解析失败（非注入行），跳过 */ }
    }
  }
  return entries;
}

// Node.js 文件头前置（shebang 必须在第 1 行，环境变量需在混淆代码执行前写入）。
// 注意返回的是完整替换内容，不是前缀；entries 为空返回 ''，调用方据此跳过注入。
// 注入条目为 公钥 + KMODE + KSTORE 合并集：三者均经 process.env 读取，位置与混淆结果无关
export function buildJsEnvHeader(entries: PersistEnvEntry[], scriptContent: string): string {
  if (!entries.length) return '';
  const shebang = '#!/usr/bin/env node';
  let body = scriptContent.replace(new RegExp('^' + shebang + '[^\\S\\n]*\\n?'), '');
  body = body.replace(new RegExp('\\n' + shebang, 'g'), '\n');
  body = body.replace(new RegExp('\\};\\s*' + shebang, 'g'), '};');
  body = body.replace(/^\n+/, '');
  const block = entries.map(e => `process.env[${JSON.stringify(e.key)}]=${JSON.stringify(e.value)};`).join('') + '\n';
  return shebang + '\n' + block + body;
}

// Python 文件头前置；若源码以 shebang 开头则插到第一行之后（条目口径同上：公钥 + KMODE + KSTORE）
export function buildPyEnvHeader(entries: PersistEnvEntry[], scriptContent: string): string {
  if (!entries.length) return '';
  const block = [
    'import os as _os',
    ...entries.map(e => `_os.environ[${JSON.stringify(e.key)}] = ${JSON.stringify(e.value)}`)
  ].join('\n') + '\n';
  if (scriptContent.startsWith('#!')) {
    const nl = scriptContent.indexOf('\n');
    return nl === -1 ? scriptContent + '\n' + block : scriptContent.slice(0, nl + 1) + block + scriptContent.slice(nl + 1);
  }
  return block + scriptContent;
}

// ============ 下载源配置（版本渠道 + GitHub 加速）统一读取与解析 ============
// 配置由 AgentDownload.vue 的下载设置页写入 localStorage，此处只读；
// 热升级（update.ts）与其共用同一份设置，保证两处拉取行为一致。

export const SOURCE_STORAGE_KEY = 'kisama_agent_source_config';

export interface AgentSourceConfig {
  versionChannel: AgentReleaseChannel;
  /** 渠道=custom 时的 tag 或分支名 */
  customRef: string;
  useCdn: boolean;
  cdnNodeId: string;
  cdnCustomBase: string;
}

const DEFAULT_SOURCE_CONFIG: AgentSourceConfig = {
  versionChannel: 'latest',
  customRef: '',
  useCdn: false,
  cdnNodeId: GH_ACCELERATORS[0].id,
  cdnCustomBase: ''
};

/** 从 localStorage 读取下载源配置，字段逐个校验，损坏/缺失回默认值 */
export function readAgentSourceConfig(): AgentSourceConfig {
  const cfg: AgentSourceConfig = { ...DEFAULT_SOURCE_CONFIG };
  try {
    const saved = localStorage.getItem(SOURCE_STORAGE_KEY);
    if (!saved) return cfg;
    const parsed = JSON.parse(saved);
    if (parsed.versionChannel === 'latest' || parsed.versionChannel === 'prerelease' || parsed.versionChannel === 'custom') {
      cfg.versionChannel = parsed.versionChannel;
    }
    if (typeof parsed.customRef === 'string') cfg.customRef = parsed.customRef;
    if (typeof parsed.useCdn === 'boolean') cfg.useCdn = parsed.useCdn;
    if (typeof parsed.cdnNodeId === 'string' && GH_ACCELERATORS.some(a => a.id === parsed.cdnNodeId)) {
      cfg.cdnNodeId = parsed.cdnNodeId;
    }
    if (typeof parsed.cdnCustomBase === 'string') cfg.cdnCustomBase = parsed.cdnCustomBase;
  } catch { /* 忽略损坏的本地配置 */ }
  return cfg;
}

/** 自选渠道留空 / 自定义加速前缀留空：配置未完成，禁止据此拉取源码 */
export function isSourceConfigInvalid(cfg: AgentSourceConfig): boolean {
  return (cfg.versionChannel === 'custom' && !cfg.customRef.trim())
    || (cfg.useCdn && cfg.cdnNodeId === 'custom' && !cfg.cdnCustomBase.trim());
}

/** 实际生效的加速节点；未启用、节点不存在或自定义前缀为空 → null（直连） */
export function resolveAccelerator(cfg: AgentSourceConfig): GhAccelerator | null {
  if (!cfg.useCdn) return null;
  const found = GH_ACCELERATORS.find(a => a.id === cfg.cdnNodeId);
  if (!found) return null;
  const base = found.id === 'custom' ? cfg.cdnCustomBase.trim() : found.base;
  return base ? { ...found, base } : null;
}

/**
 * 实际生效的加速节点 → Go 服务脚本内 KISAMA_GH_MIRROR 可用的前缀镜像。
 * 前缀式节点（ghproxy / 自定义）直接透传其 base；jsDelivr 是改写式文件 CDN，
 * 不能拼成 `{prefix}/{原始URL}`，因此回退到首个内置前缀镜像（先跳过脚本内直连 GitHub，
 * 脚本自身候选链末尾仍保留 jsDelivr 回退）；未启用加速返回 ''（脚本维持直连优先逻辑）。
 */
export function resolveGhMirrorPrefix(acc: Pick<GhAccelerator, 'kind' | 'base'> | null): string {
  if (!acc) return '';
  if (acc.kind === 'prefix') return acc.base.trim().replace(/\/+$/, '');
  const fallback = GH_ACCELERATORS.find(a => a.kind === 'prefix');
  return fallback ? fallback.base.trim().replace(/\/+$/, '') : '';
}

/** 版本渠道 → raw 地址使用的 ref；custom 可填分支名（raw 直链 tag/分支通吃），失败抛错 */
export async function resolveSourceRef(cfg: AgentSourceConfig): Promise<string> {
  if (cfg.versionChannel === 'custom') return cfg.customRef.trim();
  if (cfg.versionChannel === 'prerelease') {
    const releases = await fetchReleaseList();
    if (!releases.length) throw new Error('GitHub releases 列表为空，无法确定预发布版本');
    return releases[0].tag;
  }
  return fetchLatestReleaseTag();
}
