// src/lib/ai/node-tools.ts
// 方案 B：AgentClient 节点远程工具执行适配器
// - 把 tools.ts 里声明的 30 个 node* 顶层工具映射到 AgentClient 现有 /api/* 方法
// - 不经过 MCP、不需要 mcp_token，复用节点密钥 + ECDSA 签名 + ECIES/AES 加密通道与中转选路
// - 统一做参数校验、节点解析、只读模式二次校验、结果摘要/截断/脱敏、错误映射与 meta 标记
// - mutation 语义：本地校验失败/只读拒绝为 false；真正派发写入/危险请求前置 true 并在异常中保留

import type { AgentNode } from '../../types';
import type { AiActionResult } from './types';
import { loadAiConfig } from './types';
import { formatBytes } from '../format';
import { useNodes } from '../../composables/useNodes';
import {
  createClientForNode,
  BASEINFO_TRUST_TTL_MS,
  summarizeFileMutationResponse,
  summarizeFileDeleteResponse,
  summarizeFileAuthorityResponse,
  type AgentClient,
  type BaseInfo,
  type SystemStatus,
  type FileOperationSummary,
  type FileListResponse,
  type FileAuthQueryResponse,
  type TaskStatus,
  type TaskListResponse,
  type CronListResponse,
  type TaskLogResponse,
  type TaskLogSummary,
  type ExecResponse,
  type FileZipResponse,
  type FileUnzipResponse,
  type ArgoTunnelListResponse,
  type ArgoCreateResponse,
  type ArgoDeleteResponse,
  type ArgoBindResponse,
  type HubStatusResponse,
  type HubRegistrationSnapshot,
  type ProxyWhitelistConfig,
  type UpgradeStatusResponse,
  type UpgradeTriggerResponse,
  type ProxyWhitelistScope,
} from '../agent-client';
import { getNodeToolRisk, type NodeToolRisk } from './tools';
import { sanitizeOutbound } from './llm';

const MAX_ARGS_BYTES = 256 * 1024;

interface NodeToolMeta extends Record<string, unknown> {
  nodeOps: true;
  tool: string;
  level: 'read' | 'write' | 'danger';
  readOnly: boolean;
  mutation: boolean;
  observCap: number;
  nodeId?: string;
  nodeName?: string;
  action?: string;
}

interface NodeToolCtx {
  tool: string;
  args: Record<string, any>;
  node: AgentNode;
  client: AgentClient;
  risk: NodeToolRisk;
  meta: NodeToolMeta;
}

// ==================== 结果与元数据辅助 ====================

function okResult(ctx: NodeToolCtx, observed: string, extraMeta: Record<string, unknown> = {}): AiActionResult {
  return { ok: true, observed, meta: { ...ctx.meta, ...extraMeta } };
}

function failResult(ctx: NodeToolCtx, error: string, observed?: string): AiActionResult {
  return { ok: false, error, ...(observed ? { observed } : {}), meta: { ...ctx.meta } };
}

/** 远端工具结果统一脱敏：文件内容/命令输出/任务日志里的私钥、Token 在进入
 *  AI 上下文与本地 trace 之前就替换掉（出站前仍会再做一次兜底） */
function redactResult(result: AiActionResult): AiActionResult {
  const out: AiActionResult = { ...result };
  if (typeof out.observed === 'string') out.observed = sanitizeOutbound(out.observed);
  if (typeof out.error === 'string') out.error = sanitizeOutbound(out.error);
  return out;
}

function markMutation(ctx: NodeToolCtx): void {
  if (ctx.risk.level !== 'read') ctx.meta.mutation = true;
}

function clipResult(text: string, cap = 12_000): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n…[已截断，共 ${text.length} 字符，仅展示前 ${cap} 字符]`;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function fmtNum(value: unknown): string {
  const n = num(value, NaN);
  if (!Number.isFinite(n)) return '?';
  return String(Math.round(n * 100) / 100);
}

function fmtTime(input: unknown): string {
  if (input === null || input === undefined || input === '') return '-';
  if (typeof input === 'number' && Number.isFinite(input)) {
    const ms = input < 1e12 ? input * 1000 : input;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? String(input) : d.toISOString();
  }
  return String(input);
}

function fmtDuration(secondsInput: unknown): string {
  const s = Math.max(0, Math.floor(num(secondsInput, 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}天`);
  if (h) parts.push(`${h}小时`);
  if (m) parts.push(`${m}分`);
  if (sec || !parts.length) parts.push(`${sec}秒`);
  return parts.join('');
}

// ==================== 参数校验辅助 ====================

function reqString(args: Record<string, any>, key: string, tool: string): string {
  const v = args?.[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`${tool} 缺少必填字符串参数 ${key}`);
  }
  return v.trim();
}

function optString(args: Record<string, any>, key: string, tool: string): string | undefined {
  const v = args?.[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new Error(`${tool} 参数 ${key} 必须是字符串`);
  const s = v.trim();
  return s || undefined;
}

function asBool(value: unknown, key: string, tool: string, dflt = false): boolean {
  if (value === undefined || value === null) return dflt;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  throw new Error(`${tool} 参数 ${key} 必须是布尔值`);
}

function asInt(value: unknown, key: string, tool: string, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) {
    throw new Error(`${tool} 参数 ${key} 必须是整数`);
  }
  if (n < min || n > max) throw new Error(`${tool} 参数 ${key} 超出范围（${min}~${max}）`);
  return n;
}

function optPort(args: Record<string, any>, key: string, tool: string): number | undefined {
  if (args?.[key] === undefined || args?.[key] === null || args?.[key] === '') return undefined;
  return asInt(args[key], key, tool, 1, 65535);
}

function asStringArray(value: unknown, key: string, tool: string, opts: { nonEmpty?: boolean; max?: number } = {}): string[] {
  if (!Array.isArray(value)) throw new Error(`${tool} 参数 ${key} 必须是字符串数组`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`${tool} 参数 ${key} 的每一项都必须是非空字符串`);
    }
    out.push(item.trim());
  }
  if (opts.nonEmpty !== false && out.length === 0) throw new Error(`${tool} 参数 ${key} 不能为空数组`);
  if (opts.max && out.length > opts.max) throw new Error(`${tool} 参数 ${key} 最多 ${opts.max} 项`);
  return out;
}

function asStringMap(value: unknown, key: string, tool: string, opts: { nonEmpty?: boolean } = {}): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${tool} 参数 ${key} 必须是对象映射（字符串键 → 字符串值）`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const keyName = String(k || '').trim();
    if (!keyName) throw new Error(`${tool} 参数 ${key} 含空键`);
    if (typeof v !== 'string') throw new Error(`${tool} 参数 ${key}.${keyName} 的值必须是字符串`);
    out[keyName] = v;
  }
  if (opts.nonEmpty !== false && Object.keys(out).length === 0) {
    throw new Error(`${tool} 参数 ${key} 不能为空对象`);
  }
  return out;
}

function asPortArray(value: unknown, key: string, tool: string, allowEmpty = false): number[] {
  if (!Array.isArray(value)) throw new Error(`${tool} 参数 ${key} 必须是端口数组`);
  if (!allowEmpty && value.length === 0) throw new Error(`${tool} 参数 ${key} 不能为空数组`);
  if (value.length > 512) throw new Error(`${tool} 参数 ${key} 条目过多（最多 512 个）`);
  return value.map((item, idx) => asInt(item, `${key}[${idx}]`, tool, 1, 65535));
}

// ==================== 节点解析与错误映射 ====================

function resolveNode(key: string): AgentNode {
  const { nodes } = useNodes();
  const list = nodes.value || [];
  const byId = list.find(n => n.id === key);
  if (byId) return byId;
  const byName = list.filter(n => n.name === key);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(`节点名称「${key}」存在重名（${byName.length} 个），请改用节点 id 精确指定（可先调用 getNodeList 查看）`);
  }
  throw new Error(`找不到节点「${key}」（可先调用 getNodeList 查准确节点名称或 id）`);
}

function mapNodeToolError(err: any): string {
  const code = err?.code;
  if (code === 'no_https_relay' || code === 'https_mixed_content') {
    return err?.message || '当前页面为 HTTPS 安全上下文，禁止直连明文 HTTP 节点（无可用 HTTPS 中转）';
  }
  const status = Number(err?.statusCode ?? err?.status ?? 0);
  const detail = String(err?.message ?? err ?? '').slice(0, 300);
  if (status === 401) {
    return `节点认证失败（HTTP 401）：请检查节点 ECDSA/ECIES 密钥配置，或重新同步节点（${detail}）`;
  }
  if (status === 403) {
    // 区分“验签/密钥认证失败”与“文件根目录/权限沙箱拒绝”（如 Access denied: outside root）
    const sandboxDenied = /access denied|outside root|permission denied|forbidden/i.test(detail)
      && !/signature|invalid auth|unauthorized|验签|签名/i.test(detail);
    if (sandboxDenied) return `节点拒绝访问（HTTP 403）：${detail}`;
    return `节点认证失败（HTTP 403）：请检查节点 ECDSA/ECIES 密钥配置，或重新同步节点（${detail}）`;
  }
  if (status === 405) {
    return `节点不支持该端点/请求方法（HTTP 405：可能 agent 版本过低或该语言端未实现，可升级 agent 或换用其他工具）：${detail}`;
  }
  if (status === 404) {
    // 区分“端点不存在（版本/语言端不支持）”与“业务资源不存在（文件/隧道/注册项）”
    const endpointMissing = /endpoint context route not found|not found:\s*(GET|POST|PUT|DELETE|PATCH|HEAD)\s+\//i.test(detail)
      || /^\{?"?detail"?\s*:\s*"Not Found"\}?$/i.test(detail.trim())
      || /^Not Found$/i.test(detail.trim());
    if (endpointMissing) {
      return `节点不支持该端点（HTTP 404：可能 agent 版本过低或该语言端未实现，可升级 agent 或换用其他工具）：${detail}`;
    }
    return `节点未找到目标资源（HTTP 404）：${detail}`;
  }
  if (status === 422) return `参数不合法（HTTP 422）：${detail}`;
  if (409 === status) return `节点状态冲突（HTTP 409）：${detail}`;
  if (status >= 500) return `节点内部/网关错误（HTTP ${status}）：${detail}`;
  if (err?.name === 'AbortError' || /timeout|超时/i.test(`${err?.name || ''} ${detail}`)) {
    return `节点请求超时或网络不可达：${detail}`;
  }
  if (/Failed to fetch|NetworkError|Load failed|network request failed/i.test(detail)) {
    return `节点网络不可达：${detail}`;
  }
  return detail || '节点请求失败';
}

// ==================== 只读工具摘要 ====================

/** 主机基础信息强制白名单脱敏：只保留公开展示字段，绝不透传 session_key/noise_key/其他密钥字段 */
function summarizeBaseInfo(info: BaseInfo): string {
  const safe = {
    arch: info?.arch,
    os: info?.os,
    kernel_version: info?.kernel_version,
    version: info?.version,
    cpu_name: info?.cpu_name,
    cpu_cores: info?.cpu_cores,
    mem_total: info?.mem_total,
    swap_total: info?.swap_total,
    disk_total: info?.disk_total,
    gpu_name: info?.gpu_name,
    virtualization: info?.virtualization,
    marks: Array.isArray(info?.marks) ? [...info.marks] : undefined,
    ipv4: info?.ipv4,
    ipv6: info?.ipv6,
  };
  if (!safe.arch && !safe.os && !safe.version) {
    return `节点基础信息异常（缺少 arch/os/version 字段）：${JSON.stringify(safe).slice(0, 300)}`;
  }
  return [
    `系统: ${safe.os || '?'} ${safe.arch || ''} | 内核: ${safe.kernel_version || '?'} | Agent 版本: ${safe.version || '?'}`,
    `CPU: ${safe.cpu_name || '?'}（${safe.cpu_cores ?? '?'} 核）`,
    `内存总量: ${formatBytes(num(safe.mem_total))} | 交换总量: ${formatBytes(num(safe.swap_total))} | 磁盘总量: ${formatBytes(num(safe.disk_total))}`,
    safe.gpu_name ? `GPU: ${safe.gpu_name}` : '',
    safe.virtualization ? `虚拟化: ${safe.virtualization}` : '',
    Array.isArray(safe.marks) ? `能力标记: ${safe.marks.join(', ') || '(无)'}` : '',
    `IP: ${safe.ipv4 || '(无 IPv4)'} / ${safe.ipv6 || '(无 IPv6)'}`,
  ].filter(Boolean).join('\n');
}

function summarizeStatus(s: SystemStatus): string {
  const total = num(s?.ram?.total);
  const used = num(s?.ram?.used);
  const avail = Math.max(0, total - used);
  const diskTotal = num(s?.disk?.total);
  const diskUsed = num(s?.disk?.used);
  return [
    `CPU 使用率: ${fmtNum(s?.cpu?.usage)}%`,
    `内存: 已用 ${formatBytes(used)} / 总计 ${formatBytes(total)}（可用约 ${formatBytes(avail)}）`,
    `交换: 已用 ${formatBytes(num(s?.swap?.used))} / 总计 ${formatBytes(num(s?.swap?.total))}`,
    `磁盘: 已用 ${formatBytes(diskUsed)} / 总计 ${formatBytes(diskTotal)}（剩余 ${formatBytes(Math.max(0, diskTotal - diskUsed))}）`,
    `负载: ${fmtNum(s?.load?.load1)} / ${fmtNum(s?.load?.load5)} / ${fmtNum(s?.load?.load15)}（1/5/15 分钟）`,
    `网络累计: ↑${formatBytes(num(s?.network?.totalUp))} ↓${formatBytes(num(s?.network?.totalDown))}（实时 ↑${formatBytes(num(s?.network?.up))}/s ↓${formatBytes(num(s?.network?.down))}/s）`,
    `连接: TCP ${num(s?.connections?.tcp)} / UDP ${num(s?.connections?.udp)}`,
    `运行时间: ${fmtDuration(s?.uptime)} | 进程数: ${num(s?.process)}`,
    s?.message ? `节点消息: ${s.message}` : '',
  ].filter(Boolean).join('\n');
}

function summarizeUpgradeStatus(r: UpgradeStatusResponse): string {
  const pending = r?.pending
    ? `${r.pending.from || '?'} → ${r.pending.to || '?'} @ ${fmtTime(r.pending.at)}`
    : '无';
  const last = r?.last
    ? `${r.last.result}${r.last.from || r.last.to ? `（${r.last.from || '?'} → ${r.last.to || '?'}）` : ''}${r.last.reason ? ` 原因: ${r.last.reason}` : ''} @ ${fmtTime(r.last.at)}`
    : '无';
  return [
    `升级模式: ${r?.mode || '?'} | 当前版本: ${r?.version || '?'} | PID: ${r?.pid ?? '-'}`,
    `进行中的切换: ${pending}`,
    `最近一次切换: ${last}`,
    r?.data_dir ? `数据目录: ${r.data_dir}` : '',
    r?.staging ? `暂存路径: ${r.staging}` : '',
    r?.message ? `说明: ${r.message}` : '',
  ].filter(Boolean).join('\n');
}

function summarizeFileList(path: string, res: FileListResponse): string {
  const files = Array.isArray(res?.files) ? res.files : [];
  const count = res?.count ?? files.length;
  if (!files.length) return `目录 ${path} 为空（共 0 项）${res?.message ? `：${res.message}` : ''}`;
  const limit = 200;
  const lines = files.slice(0, limit).map((f: any) => {
    const type = String(f?.type ?? '').toLowerCase();
    const isDir = type === 'dir' || type === 'directory';
    const name = f?.name ?? f?.path ?? '?';
    const size = isDir ? '-' : formatBytes(num(f?.size));
    return `- ${isDir ? '📁' : '📄'} ${name} | ${size} | 权限 ${f?.mode ?? '-'} | ${f?.path ?? '-'}`;
  });
  const more = files.length > limit ? `\n…另有 ${files.length - limit} 项未展示（可用 nodeListFiles 查看子目录缩小范围）` : '';
  return `目录 ${path} 共 ${count} 项：\n${lines.join('\n')}${more}${res?.message ? `\n说明: ${res.message}` : ''}`;
}

// ==================== 节点文本文件读取（分段/搜索/末尾） ====================

/** 大文件只读分析上限：超过后回退 nodeExec 分段处理（避免把超大文件整体拉进浏览器内存） */
const NODE_TEXT_MAX_FETCH_BYTES = 32 * 1024 * 1024;
const NODE_READ_DEFAULT_LINES = 2000;
const NODE_READ_MAX_LINES = 2000;
const NODE_GREP_DEFAULT_MATCHES = 50;
const NODE_GREP_MAX_MATCHES = 500;
const NODE_TAIL_DEFAULT_LINES = 100;
const NODE_TAIL_MAX_LINES = 2000;
/** 头部/元信息预留字符数，保证「共 X 行，已截断」等提示不会先被 observCap 截掉 */
const NODE_FILE_META_RESERVE = 700;
const NODE_GREP_LINE_MAX_CHARS = 400;

interface NodeTextFile {
  path: string;
  size: number;
  encoding: string;
  content: string;
  isBinary: boolean;
}

export function splitFileLines(content: string): string[] {
  if (!content) return [];
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  // 末尾换行不额外算一行（与 wc -l / 编辑器行号口径一致）
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function nodeFileHeader(file: NodeTextFile, totalLines?: number): string {
  const parts = [
    `文件: ${file.path || '?'}`,
    `大小: ${formatBytes(num(file.size))}`,
    `编码: ${file.encoding || 'utf-8'}`,
  ];
  if (totalLines !== undefined) parts.push(`共 ${totalLines} 行`);
  return parts.join(' | ');
}

function clipGrepLine(line: string, matchIndex: number, maxLen: number): string {
  if (line.length <= maxLen) return line;
  const head = Math.min(Math.max(0, matchIndex - Math.floor(maxLen / 3)), Math.max(0, line.length - maxLen));
  const slice = line.slice(head, head + maxLen);
  return `${head > 0 ? '…' : ''}${slice}${head + maxLen < line.length ? '…' : ''}`;
}

function isFileTooLargeError(err: any): boolean {
  const status = Number(err?.statusCode ?? err?.status ?? 0);
  if (status === 413) return true;
  const detail = String(err?.message ?? err ?? '');
  return /file too large|too large|max 1\s*mb|>1\s*mb|超过\s*1\s*mb|文件过大/i.test(detail);
}

function looksBinaryBytes(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 512);
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

async function downloadNodeFileBytes(client: AgentClient, path: string, risk: NodeToolRisk): Promise<{ bytes: Uint8Array; size: number }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), risk.timeoutMs);
  try {
    const res = await client.downloadFile(path, { dlEnc: true, signal: ac.signal });
    const headerSize = Number(res.headers['x-file-size'] || res.headers['X-File-Size'] || 0);
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const size = Number.isFinite(headerSize) && headerSize > 0 ? headerSize : bytes.length;
    if (size > NODE_TEXT_MAX_FETCH_BYTES || bytes.length > NODE_TEXT_MAX_FETCH_BYTES) {
      throw new Error(`文件过大（${formatBytes(Math.max(size, bytes.length))}），超过只读文本分析上限 ${formatBytes(NODE_TEXT_MAX_FETCH_BYTES)}；请改用 nodeExec 分段读取（需确认）`);
    }
    return { bytes, size };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读取节点文本文件：
 * - 优先走 /api/file/cat（小文件高效、带服务端二进制判定）
 * - cat 报「文件过大」（多数语言端限制 1MB）时回退 /api/file/download 裸流下载
 *   （全语言端已支持、无需升级 agent，面板侧按行切片/搜索/取末尾）
 */
export async function fetchNodeTextFile(client: AgentClient, path: string, risk: NodeToolRisk): Promise<NodeTextFile> {
  try {
    const res = await client.catFile(path);
    const isBinary = !!res?.is_binary;
    const content = isBinary ? '' : String(res?.content ?? '');
    const size = num(res?.size, content.length);
    if (!isBinary && size > NODE_TEXT_MAX_FETCH_BYTES) {
      throw new Error(`文件过大（${formatBytes(size)}），超过只读文本分析上限 ${formatBytes(NODE_TEXT_MAX_FETCH_BYTES)}；请改用 nodeExec 分段读取（需确认）`);
    }
    const encoding = String(res?.encoding || (isBinary ? 'binary' : 'utf-8')).trim();
    return {
      path: String(res?.path || path),
      size,
      encoding: encoding || (isBinary ? 'binary' : 'utf-8'),
      content,
      isBinary,
    };
  } catch (err: any) {
    if (!isFileTooLargeError(err)) throw err;
  }
  const { bytes, size } = await downloadNodeFileBytes(client, path, risk);
  if (looksBinaryBytes(bytes)) {
    return { path, size, encoding: 'binary', content: '', isBinary: true };
  }
  return {
    path,
    size,
    encoding: 'utf-8',
    content: new TextDecoder('utf-8').decode(bytes),
    isBinary: false,
  };
}

export function summarizeFileRead(file: NodeTextFile, offset: number, limit: number, charCap: number): string {
  const headerBase = nodeFileHeader(file);
  if (file.isBinary) return `${headerBase} | 二进制文件，不返回内容`;
  const lines = splitFileLines(file.content);
  const total = lines.length;
  if (!total) return `${nodeFileHeader(file, 0)}（空文件）`;
  if (offset > total) {
    return `${nodeFileHeader(file, total)} | offset=${offset} 超出文件行数范围（有效范围 1~${total}）`;
  }
  const requestedEnd = Math.min(total, offset + limit - 1);
  const bodyBudget = Math.max(200, charCap - headerBase.length - NODE_FILE_META_RESERVE);
  const out: string[] = [];
  let used = 0;
  let clippedLine = false;
  for (let i = offset - 1; i < requestedEnd; i++) {
    const line = `${i + 1}: ${lines[i]}`;
    const addLen = line.length + (out.length ? 1 : 0);
    if (used + addLen <= bodyBudget) {
      out.push(line);
      used += addLen;
      continue;
    }
    if (!out.length) {
      const maxLineLen = Math.max(20, bodyBudget - String(i + 1).length - 3);
      out.push(`${i + 1}: ${lines[i].slice(0, maxLineLen)}…`);
      clippedLine = true;
    }
    break;
  }
  const shownStart = offset;
  const shownEnd = offset + out.length - 1;
  const truncated = shownEnd < total;
  const meta = truncated
    ? `已显示第 ${shownStart}-${shownEnd} 行（共 ${total} 行，已截断）｜继续读取: offset=${shownEnd + 1} limit=${limit}；或使用 nodeGrep 搜索 / nodeTail 看末尾`
    : `已显示第 ${shownStart}-${shownEnd} 行（共 ${total} 行，完整）`;
  const clipNote = clippedLine ? `\n（单行过长，已按 ${charCap} 字符上限截短）` : '';
  return `${nodeFileHeader(file, total)}\n${meta}\n${out.join('\n')}${clipNote}`;
}

export function summarizeFileGrep(
  file: NodeTextFile,
  opts: { pattern: string; regex: boolean; caseSensitive: boolean; maxMatches: number },
  charCap: number
): string {
  const headerBase = nodeFileHeader(file);
  if (file.isBinary) return `${headerBase} | 二进制文件，不返回内容`;
  const lines = splitFileLines(file.content);
  const total = lines.length;
  const flags = opts.caseSensitive ? '' : 'i';
  let matcher: RegExp;
  if (opts.regex) {
    try {
      matcher = new RegExp(opts.pattern, flags);
    } catch (e: any) {
      throw new Error(`nodeGrep 参数 pattern 不是合法正则表达式：${e?.message || e}`);
    }
  } else {
    matcher = new RegExp(opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }
  const matches: Array<{ lineNo: number; index: number; text: string }> = [];
  for (let i = 0; i < total; i++) {
    const m = matcher.exec(lines[i]);
    if (m) matches.push({ lineNo: i + 1, index: m.index, text: lines[i] });
  }
  const modeLabel = `${opts.regex ? '正则' : '文本'}${opts.caseSensitive ? '' : '，忽略大小写'}`;
  if (!matches.length) {
    return `${nodeFileHeader(file, total)}\n未找到匹配「${opts.pattern}」（${modeLabel}）`;
  }
  const bodyBudget = Math.max(200, charCap - headerBase.length - NODE_FILE_META_RESERVE);
  const out: string[] = [];
  let used = 0;
  let clippedAny = false;
  for (const m of matches.slice(0, opts.maxMatches)) {
    const clipped = clipGrepLine(m.text, m.index, NODE_GREP_LINE_MAX_CHARS);
    if (clipped !== m.text) clippedAny = true;
    const line = `${m.lineNo}: ${clipped}`;
    const addLen = line.length + (out.length ? 1 : 0);
    if (used + addLen > bodyBudget) {
      if (!out.length) {
        const prefix = `${m.lineNo}: `;
        out.push(`${prefix}${clipped.slice(0, Math.max(20, bodyBudget - prefix.length - 1))}…`);
        clippedAny = true;
      }
      break;
    }
    out.push(line);
    used += addLen;
  }
  const shown = out.length;
  const totalMatches = matches.length;
  const truncated = totalMatches > shown;
  const meta = truncated
    ? `匹配「${opts.pattern}」(${modeLabel}): 共 ${totalMatches} 行命中，已截断，仅显示前 ${shown} 条（全文共 ${total} 行）｜可调大 maxMatches（≤${NODE_GREP_MAX_MATCHES}）或用更精确 pattern`
    : `匹配「${opts.pattern}」(${modeLabel}): 共 ${totalMatches} 行命中（全文共 ${total} 行）`;
  const clipNote = clippedAny ? '\n（过长匹配行已截短展示）' : '';
  return `${nodeFileHeader(file, total)}\n${meta}\n${out.join('\n')}${clipNote}`;
}

export function summarizeFileTail(file: NodeTextFile, lineCount: number, charCap: number): string {
  const headerBase = nodeFileHeader(file);
  if (file.isBinary) return `${headerBase} | 二进制文件，不返回内容`;
  const lines = splitFileLines(file.content);
  const total = lines.length;
  if (!total) return `${nodeFileHeader(file, 0)}（空文件）`;
  const requestedStart = Math.max(1, total - lineCount + 1);
  const bodyBudget = Math.max(200, charCap - headerBase.length - NODE_FILE_META_RESERVE);
  const picked: string[] = [];
  let used = 0;
  let clippedLine = false;
  for (let i = total - 1; i >= requestedStart - 1; i--) {
    const line = `${i + 1}: ${lines[i]}`;
    const addLen = line.length + (picked.length ? 1 : 0);
    if (used + addLen <= bodyBudget) {
      picked.push(line);
      used += addLen;
      continue;
    }
    if (!picked.length) {
      const maxLineLen = Math.max(20, bodyBudget - String(i + 1).length - 3);
      picked.push(`${i + 1}: ${lines[i].slice(-maxLineLen)}…`);
      clippedLine = true;
    }
    break;
  }
  picked.reverse();
  const shownStart = total - picked.length + 1;
  const truncatedByBudget = shownStart > requestedStart;
  const meta = truncatedByBudget
    ? `已显示第 ${shownStart}-${total} 行（共 ${total} 行，已截断：末尾 ${lineCount} 行受 ${charCap} 字符上限约束）｜更早内容用 nodeReadFile offset=${shownStart - 1} limit=${lineCount}`
    : `已显示第 ${shownStart}-${total} 行（末尾 ${lineCount} 行；共 ${total} 行，完整）`;
  const clipNote = clippedLine ? `\n（单行过长，已按 ${charCap} 字符上限截短）` : '';
  return `${nodeFileHeader(file, total)}\n${meta}\n${picked.join('\n')}${clipNote}`;
}

function summarizeFileAuthority(res: FileAuthQueryResponse): string {
  const files = Array.isArray(res?.files) ? res.files : [];
  if (!files.length) return `未返回权限信息${res?.message ? `：${res.message}` : ''}`;
  const lines = files.map((f: any) => {
    const flags = [
      `mode=${f?.mode_octal || f?.mode || '?'}`,
      f?.type ? `type=${f.type}` : '',
      f?.readable !== undefined ? `r=${f.readable ? '1' : '0'}` : '',
      f?.writable !== undefined ? `w=${f.writable ? '1' : '0'}` : '',
      f?.executable !== undefined ? `x=${f.executable ? '1' : '0'}` : '',
      f?.mount_readonly !== undefined ? `mount_ro=${f.mount_readonly ? '1' : '0'}` : '',
    ].filter(Boolean).join(' ');
    return `- ${f?.path ?? '?'}: ${flags}${f?.error ? ` | 错误: ${f.error}` : ''}${f?.message ? ` | ${f.message}` : ''}`;
  });
  return `权限查询共 ${files.length} 项：\n${lines.join('\n')}${res?.message ? `\n说明: ${res.message}` : ''}`;
}

function summarizeTaskStatus(s: TaskStatus): string {
  return [
    `一次性任务: ${s?.onetime?.pending ? '有待执行' : '无待执行'}（${num(s?.onetime?.count)} 个）`,
    `定时任务: ${s?.cron?.active ? '运行中' : '未激活'}（${num(s?.cron?.count)} 个，检查间隔 ${num(s?.cron?.check_interval)} 秒）`,
  ].join('\n');
}

function summarizeTaskList(kind: 'onetime' | 'cron', res: TaskListResponse | CronListResponse): string {
  if (kind === 'onetime') {
    const tasks = Array.isArray((res as TaskListResponse)?.tasks) ? (res as TaskListResponse).tasks : [];
    if (!tasks.length) return '一次性任务清单为空（共 0 个）';
    return `一次性任务共 ${(res as TaskListResponse).count ?? tasks.length} 个：\n${tasks.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
  }
  const map = (res as CronListResponse)?.tasks || {};
  const entries = Object.entries(map);
  if (!entries.length) return '定时任务为空（共 0 个）';
  return `定时任务共 ${(res as CronListResponse).count ?? entries.length} 个：\n${entries.map(([expr, cmd]) => `- ${expr} → ${cmd}`).join('\n')}`;
}

function summarizeLogSummary(res: TaskLogSummary): string {
  const one = res?.onetime || {} as any;
  const cron = res?.cron || {} as any;
  return [
    `一次性任务日志: 已记录 ${num(one.total_logged)}/${num(one.max_capacity)}，最近成功 ${num(one.recent_success)}，最近失败 ${num(one.recent_failed)}`,
    `定时任务日志: 已记录 ${num(cron.total_logged)}/${num(cron.max_capacity)}，最近成功 ${num(cron.recent_success)}，最近失败 ${num(cron.recent_failed)}`,
  ].join('\n');
}

function summarizeTaskLogs(kind: 'onetime' | 'cron', res: TaskLogResponse): string {
  const logs = Array.isArray(res?.logs) ? res.logs : [];
  if (!logs.length) return `${kind === 'onetime' ? '一次性' : '定时'}任务暂无日志`;
  const lines = logs.map((log: any, idx: number) => {
    const head = `#${idx + 1} [${log?.ts ?? '?'}] ${log?.type || kind}${log?.cron ? `(${log.cron})` : ''} exit=${log?.exitcode ?? '?'} cmd=${log?.cmd ?? '?'}`;
    const body = String(log?.formatted ?? log?.output ?? '');
    return `${head}\n${body}`;
  });
  return `最近 ${logs.length} 条${kind === 'onetime' ? '一次性' : '定时'}任务日志：\n${lines.join('\n---\n')}`;
}

function summarizeArgoList(res: ArgoTunnelListResponse): string {
  const tunnels = Array.isArray(res?.tunnels) ? res.tunnels : [];
  const resMsg = (res as any)?.message;
  if (!tunnels.length) return `当前没有临时隧道（共 0 条）${resMsg ? `：${resMsg}` : ''}`;
  const lines = tunnels.map(t => {
    const bits = [
      `- ${t?.tunnel_domain || '?'} → 本地端口 ${t?.port ?? '?'}`,
      `状态 ${t?.status || 'unknown'}`,
      `创建 ${t?.created_at || '?'}`,
      t?.transport ? `传输 ${t.transport}` : '',
      t?.shz_name ? `shz=${t.shz_name}${t.shz_url ? `（${t.shz_url}）` : ''}` : '',
      t?.last_error ? `最近错误: ${t.last_error}` : '',
    ].filter(Boolean);
    return bits.join(' | ');
  });
  return `临时隧道共 ${res?.count ?? tunnels.length} 条：\n${lines.join('\n')}`;
}

function summarizeHubRegistration(r: HubRegistrationSnapshot): string {
  return [
    `- ${r.kname} | ${r.url || '?'} | source=${r.source} | hub=${r.hub} | 状态=${r.tunnel_status}`,
    `  ports=[${(r.ports || []).join(', ')}] | 连续失败=${r.consecutive_failures ?? 0} | 中继计数=${r.relay_count ?? 0}`,
    r.last_error ? `  last_error=${r.last_error}` : '',
    r.last_connected_at ? `  last_connected=${r.last_connected_at}` : '',
  ].filter(Boolean).join('\n');
}

function summarizeHubStatus(res: HubStatusResponse): string {
  if (!res?.enabled) return `Hub 未启用或无注册：${res?.message || '(无说明)'}`;
  const parts: string[] = [];
  if (res.tunnel) parts.push(`静态实例（startup）：\n${summarizeHubRegistration(res.tunnel)}`);
  const regs = Array.isArray(res.registrations) ? res.registrations : [];
  if (regs.length) parts.push(`注册表共 ${regs.length} 项：\n${regs.map(summarizeHubRegistration).join('\n')}`);
  else parts.push('注册表为空');
  return [res.message ? `说明: ${res.message}` : '', ...parts].filter(Boolean).join('\n');
}

function summarizeProxyWhitelist(res: ProxyWhitelistConfig): string {
  const group = (name: string, g: any) => `${name}: env_ports=[${(g?.env_ports || []).join(', ')}] runtime_ports=[${(g?.runtime_ports || []).join(', ')}] effective_ports=[${(g?.effective_ports || []).join(', ')}]`;
  return [
    group('HUB 组（中继反代）', res?.hub),
    group('本地组（本地反代）', res?.local),
    `KSTORE 持久化: ${res?.kstore_enabled ? '启用' : '未启用（运行时白名单仅内存，重启丢失）'}`,
  ].join('\n');
}

// ==================== 写入/危险工具摘要 ====================

function summarizeFileOperation(summary: FileOperationSummary, label: string): string {
  const lines = [
    `${label}: ${summary.conclusion} | 共 ${summary.total} 项，成功 ${summary.success}，失败 ${summary.failed}，跳过 ${summary.skipped}，未找到 ${summary.notFound}，未知 ${summary.unknown}${summary.inconsistent ? '（响应计数不一致）' : ''}`,
    summary.message ? `说明: ${summary.message}` : '',
    ...summary.items.slice(0, 80).map(it => `- [${it.status}] ${it.path}${it.message ? `：${it.message}` : ''}`),
    summary.items.length > 80 ? `…另有 ${summary.items.length - 80} 项未展示` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function summarizeZip(res: FileZipResponse): string {
  const results = Array.isArray(res?.results) ? res.results : [];
  const lines = results.slice(0, 80).map(r => `- [${r?.status || '?'}] ${r?.item || '?'}${r?.added !== undefined ? `（${r.added} 条目）` : ''}${r?.error ? `：${r.error}` : ''}`);
  return [
    `压缩结果: status=${res?.status || '?'} | 归档=${res?.path || '?'} | 条目数=${res?.entries ?? '?'} | 大小=${formatBytes(num(res?.size))}`,
    res?.message ? `说明: ${res.message}` : '',
    ...lines,
    results.length > 80 ? `…另有 ${results.length - 80} 项未展示` : '',
  ].filter(Boolean).join('\n');
}

function summarizeUnzip(res: FileUnzipResponse): string {
  const files = Array.isArray(res?.files) ? res.files : [];
  const shown = files.slice(0, 100);
  return [
    `解压结果: status=${res?.status || '?'} | 压缩包=${res?.path || '?'} | 目标目录=${res?.dest || '?'}`,
    `已解压 ${res?.extracted ?? '?'} 个，跳过 ${res?.skipped ?? '?'} 个${res?.files_truncated ? '（文件清单被服务端截断）' : ''}`,
    res?.message ? `说明: ${res.message}` : '',
    shown.length ? `文件: ${shown.join(', ')}${files.length > shown.length ? ` …另有 ${files.length - shown.length} 个` : ''}` : '',
  ].filter(Boolean).join('\n');
}

function summarizeArgoCreate(res: ArgoCreateResponse): string {
  return [
    `创建隧道: ${res?.created ? '成功' : '未创建'} | 端口=${res?.port ?? '?'} | 域名=${res?.tunnel_domain || '(无)'}`,
    `状态=${res?.tunnel_status || 'unknown'}${res?.transport ? ` | 传输=${res.transport}` : ''}${res?.shz_name ? ` | shz=${res.shz_name}${res.shz_url ? `（${res.shz_url}）` : ''}` : ''}`,
    res?.message ? `说明: ${res.message}` : '',
  ].filter(Boolean).join('\n');
}

function summarizeArgoDelete(res: ArgoDeleteResponse): string {
  return `删除隧道: 端口=${res?.port ?? '?'} | 删除数量=${res?.deleted ?? '?'}${res?.message ? ` | 说明: ${res.message}` : ''}`;
}

function summarizeArgoBind(res: ArgoBindResponse): string {
  return [
    `隧道绑定: ${res?.bound ? '已绑定' : '未绑定'} | 端口=${res?.port ?? '?'}${res?.tunnel_domain ? ` | 域名=${res.tunnel_domain}` : ''}`,
    res?.shz_name ? `shz_name=${res.shz_name}${res.shz_url ? ` | shz_url=${res.shz_url}` : ''}` : '',
    res?.message ? `说明: ${res.message}` : '',
  ].filter(Boolean).join('\n');
}

// ==================== 工具分发 ====================

async function dispatchNodeTool(ctx: NodeToolCtx): Promise<AiActionResult> {
  const { tool, args, client, risk, meta } = ctx;

  switch (tool) {
    // ---------- 只读 ----------
    case 'nodeBaseInfo': {
      const info = await client.getBaseInfo();
      return okResult(ctx, summarizeBaseInfo(info));
    }
    case 'nodeStatus': {
      const status = await client.getStatus();
      return okResult(ctx, summarizeStatus(status));
    }
    case 'nodeUpgradeStatus': {
      const res = await client.getUpgradeStatus({ timeoutMs: risk.timeoutMs });
      return okResult(ctx, summarizeUpgradeStatus(res));
    }
    case 'nodeListFiles': {
      const path = reqString(args, 'path', tool);
      const recursive = asBool(args.recursive, 'recursive', tool, false);
      const res = await client.listFiles(path, recursive);
      return okResult(ctx, summarizeFileList(path, res));
    }
    case 'nodeReadFile': {
      const path = reqString(args, 'path', tool);
      const offset = args.offset === undefined || args.offset === null || args.offset === ''
        ? 1
        : asInt(args.offset, 'offset', tool, 1, 1_000_000_000);
      const limit = args.limit === undefined || args.limit === null || args.limit === ''
        ? NODE_READ_DEFAULT_LINES
        : asInt(args.limit, 'limit', tool, 1, NODE_READ_MAX_LINES);
      const file = await fetchNodeTextFile(client, path, risk);
      return okResult(ctx, summarizeFileRead(file, offset, limit, risk.observCap));
    }
    case 'nodeGrep': {
      const path = reqString(args, 'path', tool);
      const pattern = reqString(args, 'pattern', tool);
      const regex = asBool(args.regex, 'regex', tool, false);
      const caseSensitive = asBool(args.caseSensitive, 'caseSensitive', tool, true);
      const maxMatches = args.maxMatches === undefined || args.maxMatches === null || args.maxMatches === ''
        ? NODE_GREP_DEFAULT_MATCHES
        : asInt(args.maxMatches, 'maxMatches', tool, 1, NODE_GREP_MAX_MATCHES);
      const file = await fetchNodeTextFile(client, path, risk);
      return okResult(ctx, summarizeFileGrep(file, { pattern, regex, caseSensitive, maxMatches }, risk.observCap));
    }
    case 'nodeTail': {
      const path = reqString(args, 'path', tool);
      const lineCount = args.lines === undefined || args.lines === null || args.lines === ''
        ? NODE_TAIL_DEFAULT_LINES
        : asInt(args.lines, 'lines', tool, 1, NODE_TAIL_MAX_LINES);
      const file = await fetchNodeTextFile(client, path, risk);
      return okResult(ctx, summarizeFileTail(file, lineCount, risk.observCap));
    }
    case 'nodeQueryFileAuthority': {
      const paths = asStringArray(args.paths, 'paths', tool, { nonEmpty: true, max: 200 });
      const res = await client.queryFileAuthority(paths);
      return okResult(ctx, summarizeFileAuthority(res));
    }
    case 'nodeTaskStatus': {
      const res = await client.getTaskStatus();
      return okResult(ctx, summarizeTaskStatus(res));
    }
    case 'nodeGetTasks': {
      const kind = reqString(args, 'kind', tool);
      if (kind !== 'onetime' && kind !== 'cron') throw new Error(`${tool} 参数 kind 必须是 onetime 或 cron`);
      const res = kind === 'onetime' ? await client.getOneTimeTasks() : await client.getCronTasks();
      return okResult(ctx, summarizeTaskList(kind, res));
    }
    case 'nodeGetTaskLogs': {
      const kind = reqString(args, 'kind', tool);
      if (kind !== 'onetime' && kind !== 'cron' && kind !== 'summary') {
        throw new Error(`${tool} 参数 kind 必须是 onetime、cron 或 summary`);
      }
      if (kind === 'summary') {
        const res = await client.getLogSummary();
        return okResult(ctx, summarizeLogSummary(res));
      }
      const limitRaw = args.limit === undefined || args.limit === null || args.limit === ''
        ? 20
        : asInt(args.limit, 'limit', tool, 1, 100);
      const res = kind === 'onetime' ? await client.getOneTimeLogs(limitRaw) : await client.getCronLogs(limitRaw);
      return okResult(ctx, summarizeTaskLogs(kind, res));
    }
    case 'nodeListArgoTunnels': {
      const res = await client.listArgoTunnels();
      return okResult(ctx, summarizeArgoList(res));
    }
    case 'nodeGetHubStatus': {
      const res = await client.getHubStatus();
      return okResult(ctx, summarizeHubStatus(res));
    }
    case 'nodeGetProxyWhitelist': {
      const res = await client.getProxyWhitelist();
      return okResult(ctx, summarizeProxyWhitelist(res));
    }

    // ---------- 写入 / 危险 ----------
    case 'nodeExec': {
      const cmd = reqString(args, 'cmd', tool);
      const cwd = optString(args, 'cwd', tool);
      const env = args.env === undefined || args.env === null
        ? undefined
        : asStringMap(args.env, 'env', tool, { nonEmpty: false });
      markMutation(ctx);
      const res: ExecResponse = await client.exec({
        cmd,
        ...(cwd ? { cwd } : {}),
        ...(env && Object.keys(env).length ? { env } : {}),
      });
      const output = String(res?.result ?? '');
      const header = `命令: ${res?.cmd || cmd}\n退出码: ${res?.exitcode ?? '?'} | 超时: ${res?.timeout ? '是' : '否'}\n输出${output.length > risk.observCap ? `（原 ${output.length} 字符，已截断）` : ''}:\n${clipResult(output || '(无输出)', risk.observCap)}`;
      if (res?.timeout) return failResult(ctx, '命令执行超时', header);
      if (Number(res?.exitcode) !== 0) return failResult(ctx, `命令退出码 ${res?.exitcode}`, header);
      return okResult(ctx, header);
    }
    case 'nodeSetFileAuthority': {
      const permissions = asStringMap(args.permissions, 'permissions', tool, { nonEmpty: true });
      const recursive = asBool(args.recursive, 'recursive', tool, false);
      markMutation(ctx);
      const res = await client.setFileAuthority(permissions, recursive);
      const summary = summarizeFileAuthorityResponse(res, Object.keys(permissions).length);
      const text = summarizeFileOperation(summary, '修改权限');
      if (summary.conclusion !== 'success') return failResult(ctx, summary.message || `修改权限未全部成功（${summary.conclusion}）`, text);
      return okResult(ctx, text);
    }
    case 'nodeDeleteFiles': {
      const paths = asStringArray(args.paths, 'paths', tool, { nonEmpty: true, max: 200 });
      markMutation(ctx);
      const res = await client.deleteFiles(paths);
      const summary = summarizeFileDeleteResponse(res, paths.length);
      const text = summarizeFileOperation(summary, '删除文件');
      if (summary.conclusion !== 'success') return failResult(ctx, summary.message || `删除未全部成功（${summary.conclusion}）`, text);
      return okResult(ctx, text);
    }
    case 'nodeMoveFiles': {
      const mappings = asStringMap(args.mappings, 'mappings', tool, { nonEmpty: true });
      if (Object.keys(mappings).length > 200) throw new Error(`${tool} 单次最多 200 项映射`);
      markMutation(ctx);
      const res = await client.moveFiles(mappings);
      const summary = summarizeFileMutationResponse(res, Object.keys(mappings).length);
      const text = summarizeFileOperation(summary, '移动/重命名');
      if (summary.conclusion !== 'success') return failResult(ctx, summary.message || `移动未全部成功（${summary.conclusion}）`, text);
      return okResult(ctx, text);
    }
    case 'nodeCopyFiles': {
      const mappings = asStringMap(args.mappings, 'mappings', tool, { nonEmpty: true });
      if (Object.keys(mappings).length > 200) throw new Error(`${tool} 单次最多 200 项映射`);
      markMutation(ctx);
      const res = await client.copyFiles(mappings);
      const summary = summarizeFileMutationResponse(res, Object.keys(mappings).length);
      const text = summarizeFileOperation(summary, '复制');
      if (summary.conclusion !== 'success') return failResult(ctx, summary.message || `复制未全部成功（${summary.conclusion}）`, text);
      return okResult(ctx, text);
    }
    case 'nodeCreateDirectory': {
      const path = reqString(args, 'path', tool);
      markMutation(ctx);
      const res = await client.createDirectory(path);
      const msg = res?.message || res?.error || '';
      const text = `创建目录: status=${res?.status || '?'} | 路径=${res?.path || path}${msg ? ` | ${msg}` : ''}`;
      if (res?.status === 'error' || res?.status === 'failed' || (!res?.status && res?.error)) return failResult(ctx, msg || '创建目录失败', text);
      return okResult(ctx, text);
    }
    case 'nodeZipItems': {
      const path = reqString(args, 'path', tool);
      const items = asStringArray(args.items, 'items', tool, { nonEmpty: true, max: 200 });
      const flat = asBool(args.flat, 'flat', tool, false);
      markMutation(ctx);
      const res = await client.zipItems(path, items, flat);
      const text = summarizeZip(res);
      const failedItems = (res?.results || []).some(r => {
        const st = String(r?.status || '').toLowerCase();
        return !!r?.error || (st && !['ok', 'added', 'success', 'skipped'].includes(st));
      });
      if (String(res?.status || '').toLowerCase() === 'error' || failedItems) {
        return failResult(ctx, res?.message || '压缩存在失败项', text);
      }
      return okResult(ctx, text);
    }
    case 'nodeUnzipFile': {
      const path = reqString(args, 'path', tool);
      const destPath = optString(args, 'destPath', tool) || optString(args, 'dest_path', tool);
      const overwrite = asBool(args.overwrite, 'overwrite', tool, true);
      markMutation(ctx);
      const res = await client.unzipFile(path, destPath, overwrite);
      const text = summarizeUnzip(res);
      if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, res?.message || '解压失败', text);
      return okResult(ctx, text);
    }
    case 'nodeSetOneTimeTasks': {
      if (!Array.isArray(args.tasks)) throw new Error(`${tool} 参数 tasks 必须是字符串数组`);
      const tasks = asStringArray(args.tasks, 'tasks', tool, { nonEmpty: false, max: 500 });
      markMutation(ctx);
      const res = await client.setOneTimeTasks(tasks);
      const executed = Array.isArray(res?.executed) ? res.executed.length : 0;
      const text = `一次性任务已覆盖: 共 ${res?.count ?? tasks.length} 个${executed ? `，已执行 ${executed} 项` : ''}\n${tasks.length ? tasks.map((t, i) => `${i + 1}. ${t}`).join('\n') : '(空清单)'}`;
      return okResult(ctx, text);
    }
    case 'nodeSetCronTasks': {
      const tasks = asStringMap(args.tasks, 'tasks', tool, { nonEmpty: false });
      markMutation(ctx);
      const res = await client.setCronTasks(tasks);
      const map = res?.tasks || tasks;
      const entries = Object.entries(map);
      const text = `定时任务已覆盖: 共 ${res?.count ?? entries.length} 个\n${entries.length ? entries.map(([expr, cmd]) => `- ${expr} → ${cmd}`).join('\n') : '(空配置)'}`;
      return okResult(ctx, text);
    }
    case 'nodeTriggerOneTimeTasks': {
      markMutation(ctx);
      const res = await client.triggerOneTimeTasks();
      const results = Array.isArray(res?.results) ? res.results : [];
      const text = clipResult(`已触发一次性任务: 执行 ${res?.executed ?? results.length} 项\n${results.length ? JSON.stringify(results).slice(0, risk.observCap) : '(无执行结果明细)'}`, risk.observCap);
      return okResult(ctx, text);
    }
    case 'nodeClearTaskLogs': {
      const kind = reqString(args, 'kind', tool);
      if (kind !== 'onetime' && kind !== 'cron') throw new Error(`${tool} 参数 kind 必须是 onetime 或 cron`);
      markMutation(ctx);
      const res = kind === 'onetime' ? await client.clearOneTimeLogs() : await client.clearCronLogs();
      return okResult(ctx, `已清空${kind === 'onetime' ? '一次性' : '定时'}任务日志: cleared=${res?.cleared ?? '?'}`);
    }
    case 'nodeManageArgo': {
      const action = reqString(args, 'action', tool);
      if (!['create', 'delete', 'bind', 'unbind'].includes(action)) {
        throw new Error(`${tool} 参数 action 必须是 create / delete / bind / unbind`);
      }
      if (action === 'create') {
        const data: Record<string, any> = {};
        const port = optPort(args, 'port', tool);
        if (port !== undefined) data.port = port;
        if (args.duplicate !== undefined) data.duplicate = asBool(args.duplicate, 'duplicate', tool, false);
        if (args.quic !== undefined) data.quic = asBool(args.quic, 'quic', tool, false);
        if (args.shz !== undefined) data.shz = asBool(args.shz, 'shz', tool, false);
        const shzName = optString(args, 'shz_name', tool);
        const shzKey = optString(args, 'shz_key', tool);
        if (shzName) data.shz_name = shzName;
        if (shzKey) data.shz_key = shzKey;
        markMutation(ctx);
        const res = await client.createArgoTunnel(data);
        const text = summarizeArgoCreate(res);
        if (res?.created === false || String(res?.status || '').toLowerCase() === 'error') {
          return failResult(ctx, res?.message || '创建隧道失败', text);
        }
        return okResult(ctx, text);
      }
      const port = optPort(args, 'port', tool);
      if (port === undefined) throw new Error(`${tool} action=${action} 必须提供 port（1~65535）`);
      const tunnelDomain = optString(args, 'tunnel_domain', tool);
      if (action === 'delete') {
        markMutation(ctx);
        const res = await client.deleteArgoTunnel({ port, ...(tunnelDomain ? { tunnel_domain: tunnelDomain } : {}) });
        const text = summarizeArgoDelete(res);
        if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, res?.message || '删除隧道失败', text);
        return okResult(ctx, text);
      }
      if (action === 'bind') {
        const shzName = optString(args, 'shz_name', tool);
        const shzKey = optString(args, 'shz_key', tool);
        markMutation(ctx);
        const res = await client.bindArgoShz({
          port,
          ...(tunnelDomain ? { tunnel_domain: tunnelDomain } : {}),
          ...(shzName ? { shz_name: shzName } : {}),
          ...(shzKey ? { shz_key: shzKey } : {}),
        });
        const text = summarizeArgoBind(res);
        if (res?.bound === false || String(res?.status || '').toLowerCase() === 'error') {
          return failResult(ctx, res?.message || '绑定 shz.al 失败', text);
        }
        return okResult(ctx, text);
      }
      // unbind
      markMutation(ctx);
      const res = await client.unbindArgoShz({ port, ...(tunnelDomain ? { tunnel_domain: tunnelDomain } : {}) });
      const text = summarizeArgoBind(res);
      if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, res?.message || '解绑 shz.al 失败', text);
      return okResult(ctx, text);
    }
    case 'nodeManageHub': {
      const action = reqString(args, 'action', tool);
      if (action !== 'register' && action !== 'unregister') {
        throw new Error(`${tool} 参数 action 必须是 register 或 unregister`);
      }
      if (action === 'register') {
        const hub = reqString(args, 'hub', tool);
        if (!/^https?:\/\//i.test(hub)) throw new Error(`${tool} 参数 hub 必须以 http:// 或 https:// 开头`);
        const kname = reqString(args, 'kname', tool);
        const ports = args.ports === undefined || args.ports === null
          ? undefined
          : asPortArray(args.ports, 'ports', tool, true);
        markMutation(ctx);
        const res = await client.registerHub({ hub, kname, ...(ports ? { ports } : {}) });
        const reg = res?.registration;
        const text = [
          `Hub 注册: status=${res?.status || '?'} | 落盘=${res?.persisted ? '是' : '否（仅内存）'}`,
          reg ? summarizeHubRegistration(reg) : '',
          res?.message ? `说明: ${res.message}` : '',
        ].filter(Boolean).join('\n');
        if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, res?.message || 'Hub 注册失败', text);
        return okResult(ctx, text);
      }
      const kname = reqString(args, 'kname', tool);
      markMutation(ctx);
      const res = await client.unregisterHub(kname);
      const removed = res?.removed;
      const text = `Hub 注销: kname=${removed?.kname || kname} | status=${res?.status || '?'} | 落盘=${res?.persisted ? '是' : '否'}${removed ? `\n${summarizeHubRegistration(removed)}` : ''}`;
      if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, res?.message || 'Hub 注销失败', text);
      return okResult(ctx, text);
    }
    case 'nodeManageProxyWhitelist': {
      const action = reqString(args, 'action', tool);
      if (action !== 'set' && action !== 'clear') throw new Error(`${tool} 参数 action 必须是 set 或 clear`);
      const scope = reqString(args, 'scope', tool);
      if (scope !== 'local' && scope !== 'hub') {
        throw new Error(`${tool} 参数 scope 必须是 local 或 hub（必须显式指定，禁止省略）`);
      }
      if (action === 'set') {
        if (args.ports === undefined || args.ports === null) throw new Error(`${tool} action=set 必须提供 ports 数组（可为空数组）`);
        const ports = asPortArray(args.ports, 'ports', tool, true);
        markMutation(ctx);
        const res = await client.setProxyWhitelist(ports, scope as ProxyWhitelistScope);
        const text = `反代白名单已覆盖（${scope}）: 落盘=${res?.persisted ? '是' : '否（仅内存）'} | runtime_ports=[${(res?.runtime_ports || []).join(', ')}] | effective_ports=[${(res?.effective_ports || []).join(', ')}]`;
        if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, '设置反代白名单失败', text);
        return okResult(ctx, text);
      }
      markMutation(ctx);
      const res = await client.clearProxyWhitelist(scope as ProxyWhitelistScope);
      const text = `反代白名单已清空（${scope}）: 落盘=${res?.persisted ? '是' : '否（仅内存）'}\n${summarizeProxyWhitelist({ status: res?.status || '', hub: res?.hub as any, local: res?.local as any, kstore_enabled: !!res?.persisted })}`;
      if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, '清空反代白名单失败', text);
      return okResult(ctx, text);
    }
    case 'nodeTriggerUpgrade': {
      const version = reqString(args, 'version', tool);
      const sha256 = reqString(args, 'sha256', tool);
      const path = optString(args, 'path', tool);
      const url = optString(args, 'url', tool);
      if (!path && !url) throw new Error(`${tool} 必须提供 path 或 url 之一`);
      if (path && url) throw new Error(`${tool} 的 path 与 url 只能提供一个（二选一）`);
      if (url && !/^https?:\/\//i.test(url)) throw new Error(`${tool} 参数 url 必须以 http:// 或 https:// 开头`);
      const env = args.env === undefined || args.env === null
        ? undefined
        : asStringMap(args.env, 'env', tool, { nonEmpty: false });
      const allowDowngrade = args.allow_downgrade === undefined
        ? undefined
        : asBool(args.allow_downgrade, 'allow_downgrade', tool, false);
      markMutation(ctx);
      const res: UpgradeTriggerResponse = await client.triggerUpgrade(
        {
          version,
          sha256,
          ...(path ? { path } : {}),
          ...(url ? { url } : {}),
          ...(env && Object.keys(env).length ? { env } : {}),
          ...(allowDowngrade !== undefined ? { allow_downgrade: allowDowngrade } : {}),
        },
        { timeoutMs: risk.timeoutMs }
      );
      const text = `热升级请求: result=${res?.result || '?'} | 模式=${res?.mode || '?'} | ${res?.from || '?'} → ${res?.to || res?.version || version}${res?.status ? ` | status=${res.status}` : ''}`;
      if (String(res?.status || '').toLowerCase() === 'error') return failResult(ctx, (res as any)?.message || '触发热升级失败', text);
      return okResult(ctx, text);
    }
    default:
      return failResult(ctx, `节点工具未实现: ${tool}`);
  }
}

/**
 * 执行一个 node* 节点工具。所有参数/节点/只读校验错误都以 { ok:false, meta.mutation:false } 返回，
 * 只有通过校验并真正派发写入/危险请求后才把 meta.mutation 置为 true（异常路径保留 true）。
 */
export async function executeNodeToolCall(toolName: string, rawArgs: Record<string, any>): Promise<AiActionResult> {
  const risk = getNodeToolRisk(toolName);
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const meta: NodeToolMeta = {
    nodeOps: true,
    tool: toolName,
    level: risk?.level ?? 'danger',
    readOnly: risk?.level === 'read',
    mutation: false,
    observCap: risk?.observCap ?? 4_000,
  };
  if (!risk) return { ok: false, error: `未知节点工具: ${toolName}`, meta };
  try {
    if (JSON.stringify(args).length > MAX_ARGS_BYTES) {
      return { ok: false, error: `参数过大（超过 ${Math.floor(MAX_ARGS_BYTES / 1024)} KiB 上限），请缩小参数后重试`, meta };
    }
    // 只读模式二次校验（确认层已做一次；防止其他入口直接调用 executeToolCall 绕过）
    const cfg = loadAiConfig();
    if (cfg?.nodeTools?.readOnlyOnly && risk.level !== 'read') {
      return { ok: false, error: `当前为只读模式，${toolName} 为${risk.level === 'danger' ? '危险' : '写入'}操作，已拒绝`, meta };
    }
    const nodeKey = String(args.node ?? '').trim();
    if (!nodeKey) return { ok: false, error: `${toolName} 缺少必填参数 node（节点名称或 id）`, meta };
    const node = resolveNode(nodeKey);
    meta.nodeId = node.id;
    meta.nodeName = node.name;
    if (typeof args.action === 'string' && args.action.trim()) meta.action = args.action.trim();
    const { globalConfig, updateNodeRuntime } = useNodes();
    const client = createClientForNode(node, globalConfig.value, { timeout: risk.timeoutMs });
    // 🔐 会话预热防重放：lastConnected 超过信任窗口时 createClientForNode 不会种入 session_key，
    // 首个带体请求会以明文体发出（仍验签）后才因响应无法解密触发自愈重试——对 POST/PUT/DELETE
    // 非幂等请求会造成远端重复执行（新建目录首次成功、重试却 409；命令被执行两次）。
    // 因此：只读工具用缓存窗口内 baseinfo（超窗安全握手一次），写入/危险工具恒先做一次
    // 幂等 GET /api/baseinfo 刷新会话，确保业务请求一次成功、不触发重放。
    const sessionStale = !node.baseinfo?.session_key
      || !node.lastConnected
      || Date.now() - node.lastConnected > BASEINFO_TRUST_TTL_MS;
    const freshInfo = risk.level === 'read'
      ? await client.getBaseInfo({ maxAgeMs: BASEINFO_TRUST_TTL_MS })
      : await client.getBaseInfo();
    if (sessionStale || risk.level !== 'read') {
      updateNodeRuntime(node.id, { baseinfo: freshInfo, lastConnected: Date.now() });
    }
    const ctx: NodeToolCtx = { tool: toolName, args, node, client, risk, meta };
    return redactResult(await dispatchNodeTool(ctx));
  } catch (err: any) {
    return redactResult({ ok: false, error: mapNodeToolError(err), meta });
  }
}
