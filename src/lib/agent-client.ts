// src/lib/agent-client.ts
/**
 * Agent Client SDK (Crypto + Auth Enabled)
 * 支持：AES-256-GCM 请求加密、ECIES 响应解密、ECDSA 请求签名认证
 */
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { gcm } from '@noble/ciphers/aes';
import { readProxyConfig, resolveOutboundRoute } from './proxy-health';
import { isVersionAtLeast } from './version';
import { MIN_SUPPORTED_AGENT_VERSION } from './node-meta';
import { b64ToBytes, bytesToB64, bytesToHex, hexToBytes } from './b64';
import type { AgentNode, NodeRelayMode } from '../types';

// ==================== 中转选路共享调度 ====================

/**
 * 归一化域名为纯主机名（去协议、去路径、去查询、转小写），用于中转站与被访问节点自身的域名比对
 */
export function normalizeProxyHost(domain: string): string {
  return String(domain || '')
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split('?')[0]
    .toLowerCase();
}

/**
 * 智能中传调度（模块级共享版）：选出中转站点（返回站点前缀，如 https://relay.example.com；
 * 不可用则返回 null 直连）。
 * 🔥 核心反自吃策略：自己不能中转自己 —— 候选池中与被访问节点自身域名相同的中转站直接剔除；
 *    即使配置了「中转全部站点（含 HTTPS）」且候选池只剩自己，也绝不选中，找不到别的中转站就降级直连。
 * opts.alwaysTunnel：跳过 allSites/HTTPS 门禁强制走中转（保留给特殊场景，默认关闭与实例语义一致）
 * opts.ignoreGlobalSwitch：越过全局中转开关（enabled=false 时仍可用池子选路），
 *     仅供节点级「强制中转」场景使用，其余场景禁止传（保持全局门禁语义）
 * opts.relayMode：节点级三态中转模式 —— 'direct' 强制直连（优先级最高，即使全局中转开启）；
 *     'force' 强制走中转池（等价 alwaysTunnel + ignoreGlobalSwitch，适用于证书无效的 HTTPS 节点）；
 *     'auto'/缺省：跟随全局开关与 allSites 门禁。自中转剔除对三种模式一律生效。
 */
export function pickProxyTunnelFor(
  targetUrl: string,
  opts?: { alwaysTunnel?: boolean; ignoreGlobalSwitch?: boolean; relayMode?: NodeRelayMode }
): string | null {
  try {
    if (typeof window === 'undefined') return null;
    // 🚫 节点级强制直连：即使全局中转开启也不走中转
    if (opts?.relayMode === 'direct') return null;
    // 🔁 节点级强制中转 = 越过全局开关 + 跳过 HTTPS/allSites 门禁（自中转剔除仍生效）
    const alwaysTunnel = !!opts?.alwaysTunnel || opts?.relayMode === 'force';
    const ignoreGlobalSwitch = !!opts?.ignoreGlobalSwitch || opts?.relayMode === 'force';
    const parsed = readProxyConfig();
    if (!parsed) return null;
    // 优先提取健康的绿灯站点池，如果全灭则降级回总池
    const targetPool = Array.isArray(parsed.healthyDomains) ? parsed.healthyDomains : parsed.domains;

    if (!Array.isArray(targetPool) || targetPool.length === 0) return null;
    if (!parsed.enabled && !ignoreGlobalSwitch) return null;

    const isTargetHttps = targetUrl.toLowerCase().startsWith('https://');
    const shouldTunnel = alwaysTunnel || parsed.allSites || !isTargetHttps;
    if (!shouldTunnel) return null;

    // 🔥 剔除与被访问节点自身域名相同的中转站（自己不能中转自己）
    const nodeHost = normalizeProxyHost(targetUrl);
    const usablePool = targetPool.filter(
      (d: string) => normalizeProxyHost(d) !== nodeHost
    );
    // 找不到其它中转站 → 直连回退
    if (usablePool.length === 0) return null;

    // 从可用的站点池中随机盲调，彻底杜绝抽中离线死节点或“自中转”
    return usablePool[Math.floor(Math.random() * usablePool.length)];
  } catch (e) {
    console.error('[Proxy Tunnel] Error:', e);
    return null;
  }
}

// ==================== 类型定义 ====================

// ==================== 临时密钥模块（临时授权） ====================

export interface TempEcdsaKey {
  private_key: string;
  public_key: string;
}
export interface TempEciesKey {
  private_key: string;
  public_key: string;
}
export interface TempKeyResponse {
  status: string;
  key_id: string;
  ttl_seconds: number;
  created_at: string;
  expires_at: string;
  ecdsa: TempEcdsaKey;
  ecies: TempEciesKey;
  /** 🔌 MCP Bearer Token（支持 MCP 的代理 0.7.2+ 自动返回；旧版无此字段） */
  mcp_token?: string;
  /** 🔌 MCP Bearer Token 过期时间（与 expires_at 同值） */
  mcp_expires_at?: string;
}

export interface BaseInfo {
  arch: string;
  cpu_cores: number;
  cpu_name: string;
  disk_total: number;
  gpu_name: string;
  ipv4: string | null;
  ipv6: string | null;
  mem_total: number;
  os: string;
  kernel_version: string;
  swap_total: number;
  version: string;
  virtualization: string;
  /**
   * 🏷 主机能力标记（agent 0.6.0 additive，P 级进程级静态，整份 baseinfo 随节点自动落盘/云同步）。
   * 契约（API.MD 第十五节）：已确认成立的能力短名集合，值域当前
   * root / kvm / pterodactyl / systemd / fuse（顺序固定，可同时多项）；
   * 字段缺失 = 未探测或不适用（旧版代理 / 非 Linux / 低权限副本），客户端按"未知"处理不得猜测；
   * [] = 已探测且无命中；null 非法按缺失处理；未知取值必须忽略；不得用 virtualization 反推。
   */
  marks?: string[];
  session_key: string; 
  noise_key?: {
    controller: { private: string; };
    agent: { public: string; };
  };
}

export interface SystemStatus {
  cpu: { usage: number };
  ram: { total: number; used: number };
  swap: { total: number; used: number };
  load: { load1: number; load5: number; load15: number };
  disk: { total: number; used: number };
  network: { up: number; down: number; totalUp: number; totalDown: number };
  connections: { tcp: number; udp: number };
  uptime: number;
  process: number;
  message: string;
}

// ... 保持其余原装接口契约完全不变 (ExecRequest, ExecResponse 等等均不变) ...
export interface ExecRequest { cmd: string; cwd?: string; env?: Record<string, string>; }
export interface ExecResponse { result: string; exitcode: number; timeout: boolean; cmd: string; }
export interface FileListResponse { status: string; count?: number; files: any[]; message?: string; error?: string; reason?: string; }
export interface FileAuthority {
  path: string;
  mode?: string;
  mode_octal?: string;
  type?: string;
  readable?: boolean;
  writable?: boolean;
  executable?: boolean;
  mount_readonly?: boolean;
  error?: string;
  message?: string;
  reason?: string;
  [key: string]: unknown;
}
export interface FileAuthQueryResponse { status: string; files: FileAuthority[]; message?: string; error?: string; reason?: string; }
export interface FileMutationResult {
  from?: string;
  to?: string;
  path?: string;
  status: string;
  error?: string | null;
  message?: string | null;
  reason?: string | null;
  applied?: string;
  [key: string]: unknown;
}
export interface FileAuthSetResponse { status: string; total?: number; success?: number; results?: FileMutationResult[]; message?: string; error?: string; reason?: string; }
export interface FileCatResponse { status: string; path: string; content: string; encoding: string; is_binary: boolean; size: number; }
export interface FileDownloadResponse { headers: Record<string, string>; body: string; }
export interface FileDeleteResponse { status: string; results?: FileMutationResult[]; message?: string; error?: string; reason?: string; }
export interface FileMoveResponse { status: string; total?: number; success?: number; results?: FileMutationResult[]; message?: string; error?: string; reason?: string; }
export interface FileNewDirResponse { status: string; path?: string; message?: string; error?: string; reason?: string; }
export interface FileZipResponse { status: string; message?: string; path: string; entries: number; size: number; results: { item: string; status: string; added?: number; error?: string }[]; }
export interface FileUnzipResponse { status: string; message?: string; path: string; dest: string; extracted: number; skipped: number; files: string[]; files_truncated?: boolean; }
export interface TaskListResponse { status: string; count: number; tasks: string[]; }
export interface TaskSetResponse { status: string; count: number; tasks: string[]; executed: any[]; }
export type CronTask = Record<string, string>;
export interface CronListResponse { status: string; count: number; tasks: CronTask; }
export interface CronSetResponse { status: string; count: number; tasks: CronTask; }
export interface TaskStatus { onetime: { pending: boolean; count: number }; cron: { active: boolean; count: number; check_interval: number }; }
export interface TaskLog { ts: string; cmd: string; output: string; exitcode: number; type: "onetime" | "cron"; formatted: string; cron?: string; }
export interface TaskLogResponse { status: string; count: number; logs: TaskLog[]; }
export interface TaskLogClearResponse { status: string; cleared: string; }
export interface TaskLogSummary { onetime: { total_logged: number; max_capacity: number; recent_success: number; recent_failed: number }; cron: { total_logged: number; max_capacity: number; recent_success: number; recent_failed: number }; }
export interface TaskTriggerResponse { status: string; executed: number; results: any[]; }
export interface FileUploadRawRequest {
  path: string;               // 服务器保存目录路径，例如 "/tmp/uploads"
  filename: string;           // 真实文件名，例如 "data.tar.gz"
  content: Uint8Array | Blob; // 100% 纯净的原始文件或分片二进制字节流
  chunk_id?: number;          // 当前分片索引 (从 0 开始)
  total_chunks?: number;      // 总分片数
}

export interface FileUploadRawResponse {
  status: string;
  path?: string;
  chunk_id?: number;
  completed?: boolean;
  message?: string;
  error?: string;
  reason?: string;
}

export type FileOperationKind = 'mutation' | 'delete' | 'authority';
export type FileOperationConclusion = 'success' | 'partial' | 'error' | 'unknown';
export interface FileOperationItemSummary {
  path: string;
  status: string;
  message: string;
  raw: Record<string, unknown>;
}
export interface FileOperationSummary {
  conclusion: FileOperationConclusion;
  total: number;
  success: number;
  failed: number;
  skipped: number;
  notFound: number;
  unknown: number;
  message: string;
  items: FileOperationItemSummary[];
  inconsistent: boolean;
}

const normalizeFileStatus = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const firstFileMessage = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};
const fileCount = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
};
const isFileRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function summarizeFileBatch(response: unknown, requestedCount: number, kind: FileOperationKind): FileOperationSummary {
  const record = isFileRecord(response) ? response : {};
  const outerStatus = normalizeFileStatus(record.status);
  const rawResults = Array.isArray(record.results) ? record.results : null;
  const declaredTotal = fileCount(record.total);
  const declaredSuccess = fileCount(record.success);
  const total = requestedCount > 0 ? requestedCount : declaredTotal ?? rawResults?.length ?? 0;
  const items: FileOperationItemSummary[] = (rawResults ?? []).map((raw, index) => {
    const item = isFileRecord(raw) ? raw : {};
    const status = normalizeFileStatus(item.status) || 'unknown';
    return {
      path: firstFileMessage(item.path, item.to, item.from) || `第 ${index + 1} 项`,
      status,
      message: firstFileMessage(item.message, item.error, item.reason),
      raw: item,
    };
  });

  let success = 0;
  let failed = 0;
  let skipped = 0;
  let notFound = 0;
  let unknown = 0;
  for (const item of items) {
    if ((kind === 'delete' && item.status === 'deleted') || (kind !== 'delete' && item.status === 'ok')) success++;
    else if (item.status === 'skipped') skipped++;
    else if (item.status === 'not_found') notFound++;
    else if (!item.status || item.status === 'unknown') unknown++;
    else failed++;
  }

  const inconsistent = !!(
    (declaredTotal !== undefined && declaredTotal !== total)
    || (declaredSuccess !== undefined && rawResults !== null && declaredSuccess !== success)
    || (rawResults !== null && rawResults.length !== total)
  );
  const message = firstFileMessage(record.message, record.error, record.reason);
  let conclusion: FileOperationConclusion;

  if (total === 0) {
    conclusion = 'error';
  } else if (rawResults !== null) {
    const complete = kind === 'delete'
      ? failed === 0 && unknown === 0 && items.length === total
      : success === total && items.length === total;
    if (outerStatus === 'error' || outerStatus === 'failed') conclusion = 'error';
    else if (!outerStatus || outerStatus === 'ok') {
      conclusion = complete && !inconsistent ? 'success' : (success > 0 || (kind === 'delete' && notFound > 0) ? 'partial' : 'error');
    } else {
      conclusion = success > 0 || (kind === 'delete' && notFound > 0) ? 'partial' : 'error';
    }
  } else if (kind === 'delete') {
    conclusion = outerStatus === 'error' || outerStatus === 'failed' ? 'error' : 'unknown';
  } else if (outerStatus === 'ok') {
    const countsComplete = (declaredTotal === undefined || declaredTotal === total)
      && (declaredSuccess === undefined || declaredSuccess === total);
    if (kind === 'authority') {
      conclusion = declaredTotal !== undefined && declaredSuccess !== undefined && countsComplete ? 'success' : 'unknown';
    } else {
      conclusion = countsComplete ? 'success' : 'unknown';
    }
  } else {
    conclusion = outerStatus === 'partial' ? 'partial' : (outerStatus === 'error' || outerStatus === 'failed' ? 'error' : 'unknown');
  }

  return { conclusion, total, success, failed, skipped, notFound, unknown, message, items, inconsistent };
}

export const summarizeFileMutationResponse = (response: unknown, requestedCount: number): FileOperationSummary =>
  summarizeFileBatch(response, requestedCount, 'mutation');
export const summarizeFileDeleteResponse = (response: unknown, requestedCount: number): FileOperationSummary =>
  summarizeFileBatch(response, requestedCount, 'delete');
export const summarizeFileAuthorityResponse = (response: unknown, requestedCount: number): FileOperationSummary =>
  summarizeFileBatch(response, requestedCount, 'authority');

// ==================== Argo 临时隧道模块（内网映射） ====================

export interface ArgoTunnel {
  tunnel_domain: string;      // 临时隧道公网域名（含 https:// 前缀）
  port: number;               // 隧道转发的本地端口
  created_at: string;         // 创建时间（ISO8601 UTC）
  transport?: 'quic' | 'h2';  // agent 0.6.2 additive：云边实际传输。三端不对称（js 的 GET/POST 均返回、py 端被模型过滤、java 仅 POST 返回），缺失 = 未知，不猜
  // agent 0.6.4 additive：隧道状态三态（Agent 端判定，Panel 只展示不探测）。缺失 = 旧版 Agent，按 alive 处理，不猜
  status?: 'alive' | 'reconnecting' | 'failed';   // alive=存活 / reconnecting=中断自动重连中 / failed=重注册亦失败（Agent 仍低频巡检）
  last_error?: string | null;         // 最近一次失败原因（≤300 字符；java 版 null 时省略字段）
  last_error_at?: string | null;      // 最近一次失败时间（ISO8601 UTC；java 版 null 时省略字段）
  consecutive_failures?: number;      // 当前连续失败轮数（成功注册即清零）
  last_registered_at?: string | null; // 最近一次成功注册时间（ISO8601 UTC；java 版 null 时省略字段）
  // agent 0.6.8 additive：shz.al 上报绑定（§32「动态绑定 shz.al 上报」语义）。未绑定为 null / 字段省略（java 版 null 时省略）
  shz_name?: string | null;           // 绑定上报名（缺省派生「KNAME-端口」）；绑定后恒可见（首次上报异步进行，不影响该字段出现）
  shz_url?: string | null;            // 绑定上报地址（shz.al 发布页完整 URL）；管理密钥不随任何响应下发
}
export interface ArgoTunnelListResponse {
  status: string;
  count: number;              // 返回条目总数（含 failed/reconnecting，Agent 端不丢弃失效条目）
  tunnels: ArgoTunnel[];
}
export interface ArgoCreateRequest {
  port?: number;              // 缺省时使用 agent 自身监听端口
  duplicate?: boolean;        // true 时允许同一端口重复创建
  quic?: boolean;             // agent 0.6.2 additive：该隧道边缘传输走 QUIC（UDP/7844），缺省 false = h2（TCP/7844）；旧版 agent 静默忽略
  // agent 0.6.8 additive：创建后绑定 shz.al 上报（shz/shz_name/shz_key 任一非空即等效绑定）。
  // 绑定参数在注册前校验（400/409 不建隧道，无孤儿隧道）；名称缺省派生「KNAME-端口」、密钥缺省派生「名称+123」
  shz?: boolean;              // true = 创建后绑定（缺省派生名/密钥）
  shz_name?: string;          // 显式上报名（完整覆盖派生值，不再拼端口；≥3 字符，限字母数字及 +_-$=@,;/[]*）
  shz_key?: string;           // 显式管理密钥（完整覆盖派生值；≥8 字符）；不随查询/绑定响应下发
}
export interface ArgoCreateResponse {
  status: string;
  created: boolean;
  tunnel_domain?: string;
  port: number;
  created_at?: string;
  transport?: 'quic' | 'h2';  // 同 ArgoTunnel.transport：仅 js/java 返回，py 端缺失
  tunnel_status?: 'alive' | 'reconnecting' | 'failed';  // 0.6.4 additive：创建响应内状态字段名为 tunnel_status（避免与信封 status 撞名）
  last_error?: string | null;
  last_error_at?: string | null;
  consecutive_failures?: number;
  // 0.6.8 additive：绑定成功时返回（shz_url 为预测发布页地址，首次上报异步进行）；未绑定时省略/null（py 端 exclude_none）
  shz_name?: string | null;
  shz_url?: string | null;
  message?: string;
}
export interface ArgoDeleteRequest {
  port: number;               // 必填：要删除的隧道转发端口
  tunnel_domain?: string;     // 同一端口多条隧道时用于精确定位
}
export interface ArgoDeleteResponse {
  status: string;
  deleted: number;
  port: number;
  tunnels?: ArgoTunnel[];     // 0.6.8 起：绑定条目同样携带删除前的 shz_name/shz_url 供复核
  message?: string;
}
/** 绑定/解绑 shz.al 上报请求（POST /api/argo/bind 全字段；DELETE 仅取 port/tunnel_domain） */
export interface ArgoBindRequest {
  port: number;               // 必填：目标隧道转发端口
  tunnel_domain?: string;     // 同端口多隧道时精确定位；缺省且仅一条隧道时直接绑定该条
  shz_name?: string;          // 显式上报名（≥3 字符，限字母数字及 +_-$=@,;/[]*）；缺省派生「KNAME-端口」
  shz_key?: string;           // 显式管理密钥（≥8 字符）；缺省派生「最终名称+123」；不随响应下发
}
export type ArgoUnbindRequest = Pick<ArgoBindRequest, 'port' | 'tunnel_domain'>;
export interface ArgoBindResponse {
  status: string;             // "ok" / "error"
  bound: boolean;             // true=已绑定（POST 成功）/ false=失败；DELETE 成功恒 false
  port: number;
  tunnel_domain?: string;     // 目标隧道公网域名（成功时返回）
  shz_name?: string | null;   // 绑定上报名（成功时返回；解绑成功后 null）
  shz_url?: string | null;    // 绑定上报地址（成功时返回；解绑成功后 null）
  message?: string;           // 失败原因（仅 status=error 时出现）
}

// ==================== Hub 中继模块（KMODE=3，agent 0.6.6+，py/js/java） ====================
// agent 出站 WS 长连自建 kisama-hub，hub 借公网线路开放 /{kname}/api/* 中继；
// 动态注册契约见 Kisama_agent docs/API.MD 第十九节（19.8/19.9）。

/** hub 注册项快照（GET /api/hub 的 tunnel 与 registrations[] 共用同一结构） */
export interface HubRegistrationSnapshot {
  tunnel_status: 'alive' | 'reconnecting' | 'failed'; // 中继隧道状态（对齐 /api/argo 三态惯例）
  source: 'startup' | 'dynamic';                      // 注册来源：startup=KMODE=3 静态注册 / dynamic=POST /api/hub 动态注册
  hub: string;                  // 原始 hub 配置；shz.al 别名的尾斜杠属于别名身份
  kname: string;                // 注册名（注册表唯一键）
  url: string;                  // 中继访问地址；别名首次解析前可能仍指向 shz.al
  resolved_hub?: string | null; // 最后一次成功解析的真实 Hub，仅供展示，不是拨号缓存
  public_url?: string | null;   // 公网 Hub 基址，不含 /{kname}
  ports: number[];              // 端口反代白名单（KHUB_PORTS，空 = 禁用端口反代）
  consecutive_failures: number; // 当前连续失败轮数
  last_error?: string | null;         // 最近一次失败原因
  last_error_at?: string | null;      // 最近一次失败时间（ISO8601 UTC）
  last_connected_at?: string | null;  // 最近一次成功连接时间（ISO8601 UTC）
  relay_count: number;          // 累计中继请求数
}
export interface HubStatusResponse {
  status: string;
  enabled: boolean;             // false = 无任何 hub 注册的旧形态（此时仅 message 有值，无 tunnel/registrations）
  message?: string;
  tunnel?: HubRegistrationSnapshot | null;    // KMODE=3 静态实例快照（未配置则 null/缺省）
  registrations?: HubRegistrationSnapshot[];  // 全量注册表快照（startup + dynamic 共存，kname 唯一键）
}
export interface HubRegisterRequest {
  hub: string;                  // hub 基址（http/https）
  kname: string;                // 注册名 ^[a-z0-9][a-z0-9-]{1,62}$，保留名（api/agents/health/tunnel/static/sub/favicon.ico）拒绝
  ports?: number[];             // 选填端口反代白名单，缺省空数组
}
export interface HubRegisterResponse {
  status: string;
  persisted: boolean;           // KSTORE 启用时已落盘 kstore data.hubregs（重启自动恢复），false = 仅内存
  registration: HubRegistrationSnapshot;
  message?: string;
  code?: string;                // 失败 code：invalid_hub/invalid_name/name_taken/full/unreachable（非 2xx 由 AgentAPIError 承载，data 内可取 code）
}
export interface HubUnregisterResponse {
  status: string;
  persisted: boolean;
  removed: HubRegistrationSnapshot;
  message?: string;
}

// ==================== 运行时端口白名单（agent 0.6.7+，py/js/java/java11；go/php 不实现） ====================
// 📡 分组白名单口径（Kisama_agent docs/API.MD 二十节 20.8，0.6.7 续批六）：反代白名单拆为两组
// 独立管理——HUB 组（env KHUB_PORTS ∪ HUB 运行时）只约束 hub 端口反代 /{KNAME}/{PORT}/*；
// 本地组（env KPROXY_PORTS ∪ 本地运行时）只约束本地路由 /api/proxy(/ws)。管理入口统一在
// /api/proxy/config 端点，POST body scope 字段选组（缺省 local）；DELETE ?scope= 选组回落 env
// （无 scope 清两组——面板恒显式传 scope）。注册 ports 并入 HUB 组（19.9），本地组不受注册影响。
// 白名单外一律 403 port_not_allowed 且不发起连接；config 端点走验签（v2 真实 body 摘要）。

/** GET /api/proxy/config 单组三视图快照（组 env 部署值 / 组运行时可变列表 / 组聚合生效值） */
export interface ProxyWhitelistGroupView {
  env_ports: number[];        // 组 env（KHUB_PORTS / KPROXY_PORTS，部署者意愿，只读展示）
  runtime_ports: number[];    // 组运行时可变列表（HUB 组含注册并入；POST scope 整体覆盖）
  effective_ports: number[];  // 组生效聚合 = env ∪ runtime（排序去重），即时生效
}
/** GET /api/proxy/config 响应：HUB 组 + 本地组各自三视图 */
export interface ProxyWhitelistConfig {
  status: string;
  hub: ProxyWhitelistGroupView;    // HUB 组：只管 hub 端口反代 /{KNAME}/{PORT}/*
  local: ProxyWhitelistGroupView;  // 本地组：只管本地路由 /api/proxy(/ws)
  kstore_enabled: boolean;         // KSTORE 可用：false = 运行时列表仅内存（重启丢失）
}
export type ProxyWhitelistScope = 'hub' | 'local';
/** POST /api/proxy/config 响应（所选组视图；写后需重 GET 刷新全量快照） */
export interface ProxyWhitelistSetResponse {
  status: string;
  persisted: boolean;         // KSTORE 启用且落盘 data.proxyports 成功；false = 仅内存
  scope: ProxyWhitelistScope; // 本次覆盖的组
  runtime_ports: number[];
  effective_ports: number[];
}
/** DELETE /api/proxy/config 响应（恒含两组快照；scope='all' 表示未传 scope 清了两组） */
export interface ProxyWhitelistClearResponse {
  status: string;
  persisted: boolean;
  scope: ProxyWhitelistScope | 'all';
  hub: ProxyWhitelistGroupView;
  local: ProxyWhitelistGroupView;
}

// ==================== 动态升级与管理器模式（docs/API.MD 十五，agent 0.7.3+） ====================

/** 切换窗口标记（GET /api/upgrade 的 pending） */
export interface UpgradePending {
  from?: string;
  to?: string;
  at?: number;
}

/** 最近一次切换结果（GET /api/upgrade 的 last） */
export interface UpgradeLast {
  result: 'ok' | 'rolled_back' | 'failed';
  from?: string;
  to?: string;
  at?: number;
  reason?: string;
}

/** GET /api/upgrade 响应：mode / 当前版本 / 进行中的切换 / 最近结果 / 数据目录与暂存路径 */
export interface UpgradeStatusResponse {
  status: string;
  mode: 'managed' | 'alone';
  version: string;
  pid: number | null;
  pending: UpgradePending | null;
  last: UpgradeLast | null;
  data_dir: string | null;
  staging: string | null;
  message?: string;
}

/** POST /api/upgrade 请求体：path 与 url 必须且只能提供一个 */
export interface UpgradeTriggerRequest {
  version: string;
  sha256: string;
  path?: string;
  url?: string;
  env?: Record<string, string>;
  allow_downgrade?: boolean;
}

/** POST /api/upgrade 成功响应：switching 已受理 / already_current 目标与当前一致 */
export interface UpgradeTriggerResponse {
  status: string;
  mode: 'managed';
  result: 'switching' | 'already_current';
  from?: string;
  to?: string;
  version?: string;
}

export class AgentAPIError extends Error {
  public readonly statusCode: number;
  public readonly data: unknown;
  constructor(message: string, statusCode: number, data?: unknown) {
    super(message);
    this.name = "AgentAPIError";
    this.statusCode = statusCode;
    this.data = data;
  }
}

// 从非 2xx 响应体提取可读错误信息：兼容 JSON 字符串与对象，优先 message/error/reason，再回退纯文本
const extractErrorMessage = (data: unknown, statusCode: number): string => {
  const cleanText = (text: string): string => {
    const cleaned = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
  };
  const fromObject = (value: unknown): string => {
    if (!value || typeof value !== 'object') return '';
    const record = value as Record<string, unknown>;
    for (const key of ['message', 'error', 'reason']) {
      const field = record[key];
      if (typeof field === 'string' && field.trim()) return cleanText(field);
      if (field && typeof field === 'object') {
        const nested = fromObject(field);
        if (nested) return nested;
      }
    }
    return '';
  };

  if (typeof data === 'string') {
    const text = data.trim();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        const message = fromObject(parsed);
        if (message) return message;
      } catch { /* 非 JSON 错误体按纯文本处理 */ }
      return cleanText(text);
    }
  } else {
    const message = fromObject(data);
    if (message) return message;
  }
  return `请求失败 (HTTP ${statusCode})`;
};

// ==================== 核心助手函数保持不变 (getBytes, b64ToBytes, bytesToB64, generateAuthHeaders, aesGcmEncrypt, eciesDecryptResponse) ====================
const generateNonce = (): string => bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
const getTimestamp = (): string => String(Math.floor(Date.now() / 1000));

/** sha256 小写 hex（v2 签名的 body 摘要段） */
const sha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

/** 空请求体的 SHA256（GET/DELETE 等无体请求，以及 /api/fileraw 裸流上传固定使用） */
export const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * 提取签名用的请求路径：不含 query string（含 /kisamaproxy 中转时也按原始 agent 路径签名，
 * 中转站按原始路径转发，agent 收到的即此 path）。
 * PHP 入口脚本转发形态（如 http://xx.xx/agent_froxlor.php/api/baseinfo）：
 * 入口脚本名不参与 agent 端路由，agent 实际收到的是去掉脚本名后的路径，
 * 因此签名前必须剔除该段，否则与 agent 端拼出的验签消息不一致。
 * 入口脚本按 "首段 *.php" 通用匹配（agent_froxlor.php / agent_froxlor_ai_v2.php /
 * agent_ai_v2.php 等任意入口名），不再硬编码单一文件名。
 * 兜底：与 agent 端路径规范化一致 —— 剥离后仍不以 /api/ 开头时，取最后一个 "/api/"
 * 锚点之后的路径（agent 全部路由为 /api/* 精确匹配，验签路径即此）。
 */
function getSignPath(url: string): string {
  const stripPhpEntry = (p: string): string =>
    p.replace(/^\/[^/?#]+\.php(?=\/|$)/i, '') || '/';
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split('?')[0];
  }
  path = stripPhpEntry(path);
  if (!/^\/api(\/|$)/.test(path)) {
    const anchor = path.lastIndexOf('/api/');
    if (anchor >= 0) path = path.slice(anchor);
  }
  return path || '/';
}

/**
 * 从签名私钥中提取 P-256 原始私钥字节（兼容 64 位 hex 短格式、PKCS#8 PEM、裸 Base64 DER）
 */
function extractP256PrivBytes(ecdsaSkPem: string): Uint8Array {
  // 短格式直取：64 位 hex 标量（tempkey?format=short，agent 0.5.8+）。
  // 必须先于 Base64 判定——hex 字符均为合法 base64 字符，误入 Base64 路径会解码成垃圾
  const noPrefix = ecdsaSkPem.trim().replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) return hexToBytes(noPrefix);
  const pemHeader = "-----BEGIN PRIVATE KEY-----";
  const pemFooter = "-----END PRIVATE KEY-----";
  const pemContent = ecdsaSkPem.includes(pemHeader) ? ecdsaSkPem : `${pemHeader}\n${ecdsaSkPem}\n${pemFooter}`;
  const derBase64 = pemContent.replace(pemHeader, "").replace(pemFooter, "").replace(/\s/g, "");
  if (!derBase64) throw new Error("ECDSA 私钥为空");
  const derBytes = b64ToBytes(derBase64);
  for (let i = 0; i < derBytes.length - 34; i++) {
    if (derBytes[i] === 0x04 && derBytes[i + 1] === 0x20 && i > 20 && derBytes[i - 2] === 0x04) {
      const privKeyBytes = derBytes.subarray(i + 2, i + 34);
      if (privKeyBytes.length === 32) return privKeyBytes;
    }
  }
  // 兜底：非标准 DER 包装，放宽前缀校验
  for (let i = 0; i < derBytes.length - 34; i++) {
    if (derBytes[i] === 0x04 && derBytes[i + 1] === 0x20) {
      return derBytes.subarray(i + 2, i + 34);
    }
  }
  throw new Error("无法从私钥中提取 P-256 原始私钥字节");
}

/**
 * 组装认证签名头（v2，agent ≥ 0.4.8）：五段消息
 *     message = METHOD + "\n" + PATH(不含 query) + "\n" + SHA256_HEX(bodyBytes) + "\n" + nonce + "\n" + timestamp
 * bodyBytes 必须是**实际发送的网络字节**：AES 加密请求签加密后的密文（先加密、后签名），
 * 无体请求传空（签名固定为 sha256("")），/api/fileraw 裸流按约定签空 body。
 */
async function generateAuthHeaders(
  ecdsaSkPem: string,
  method: string,
  path: string,
  bodyBytes: Uint8Array
): Promise<Record<string, string>> {
  try {
    const nonce = generateNonce();
    const timestamp = getTimestamp();
    const hasBody = bodyBytes && bodyBytes.length > 0;
    const bodyHash = hasBody ? sha256Hex(bodyBytes) : EMPTY_BODY_SHA256;
    const message = [method.toUpperCase(), path, bodyHash, nonce, timestamp].join('\n');
    const privKeyBytes = extractP256PrivBytes(ecdsaSkPem);
    const msgHash = sha256(new TextEncoder().encode(message));
    const sigObject = p256.sign(msgHash, privKeyBytes);
    const signatureBytes = sigObject.toBytes('der');
    return {
      "x-nonce": nonce,
      "x-timestamp": timestamp,
      "x-auth-token": bytesToB64(signatureBytes),
      Accept: "application/json",
      "User-agent": "ProxyControl/1.0",
    };
  } catch (err: any) {
    throw new Error(`ECDSA 签名生成失败: ${err.message}`);
  }
}

/**
 * 计算超级终端 WS 明文降级模式的认证 token（agent ≥ 0.4.8）。
 * 公式：Base64( HMAC-SHA256( key = Base64Decode(session_key), message = "kisama-ws-token-v1" ) )
 * 注意：必须先把 session_key Base64 解码成 32 字节原始值再作 HMAC key，直接拿字符串当 key 会与服务端不一致。
 */
export function computeWsDowngradeToken(sessionKeyB64: string): string {
  const raw = b64ToBytes(sessionKeyB64);
  // @noble/hashes v2 的 hmac 签名是 (hash, key, message)：key 是 session_key 解码后的 32 字节
  const mac = hmac(sha256, raw, new TextEncoder().encode('kisama-ws-token-v1'));
  return bytesToB64(mac);
}

async function aesGcmEncrypt(plaintext: string, keyBytes: Uint8Array): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = gcm(keyBytes, nonce);
  const ciphertextWithTag = cipher.encrypt(new TextEncoder().encode(plaintext));
  const tag = ciphertextWithTag.slice(-16);
  const data = ciphertextWithTag.slice(0, -16);
  return btoa(JSON.stringify({ nonce: bytesToB64(nonce), tag: bytesToB64(tag), ciphertext: bytesToB64(data) }));
}

// ==================== 0.5.6 session_key 响应解密（docs/API.MD 十二） ====================

/**
 * agent ≥ 0.5.6 起响应加密协议分流的版本门槛：
 * /api/baseinfo 恒为 ECIES（密钥分发握手），其余认证端点改用 baseinfo 下发的
 * session_key 做 AES-256-GCM 对称加密（省去每响应的非对称密钥建立）。
 */
const AGENT_SESSION_AES_VERSION = '0.5.6';

/** 解析 AES 密文容器：Base64(JSON{nonce, tag, ciphertext})，兼容直接回传 JSON 文本的实现 */
function parseAesContainerText(text: string): { nonce: string; tag: string; ciphertext: string } | null {
  try {
    let jsonText = text.trim();
    if (!jsonText.startsWith('{')) {
      jsonText = new TextDecoder().decode(b64ToBytes(jsonText.replace(/[\s\n\r]/g, '')));
    }
    if (!jsonText.startsWith('{')) return null;
    const obj = JSON.parse(jsonText);
    if (!obj || typeof obj !== 'object') return null;
    const { nonce, tag, ciphertext } = obj;
    if (typeof nonce !== 'string' || typeof tag !== 'string' || typeof ciphertext !== 'string') return null;
    return { nonce, tag, ciphertext };
  } catch {
    return null;
  }
}

/**
 * 使用 session_key（baseinfo 下发的 32 字节原始密钥）解密 0.5.6+ 认证端点响应体。
 * 容器 Base64(JSON{nonce, tag, ciphertext})，nonce 每响应随机 12 字节；
 * 服务端（PyCryptodome）ciphertext 与 tag 分离交付，@noble gcm.decrypt 期望两者拼接。
 */
export async function aesGcmDecryptResponse(base64Payload: string, keyBytes: Uint8Array): Promise<string> {
  const container = parseAesContainerText(base64Payload);
  if (!container) throw new Error('响应体不是 session_key AES 密文容器');
  const nonce = b64ToBytes(container.nonce);
  const tag = b64ToBytes(container.tag);
  const ciphertext = b64ToBytes(container.ciphertext);
  if (!nonce.length || !tag.length || !ciphertext.length) throw new Error('AES 密文容器字段缺失');
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  const plainBytes = gcm(keyBytes, nonce).decrypt(combined);
  return new TextDecoder().decode(plainBytes);
}

/**
 * aesGcmDecryptResponse 的二进制变体 (0.6.1 下载加密契约): 解密后不做 UTF-8 文本化,
 * 直接返回原始字节 —— 文件下载的密文容器可能承载任意二进制 (zip/密钥/软件), 经
 * TextDecoder 往返会损坏非 UTF-8 字节。
 */
export async function aesGcmDecryptResponseBytes(base64Payload: string, keyBytes: Uint8Array): Promise<Uint8Array> {
  const container = parseAesContainerText(base64Payload);
  if (!container) throw new Error('下载响应不是 session_key AES 密文容器');
  const nonce = b64ToBytes(container.nonce);
  const tag = b64ToBytes(container.tag);
  const ciphertext = b64ToBytes(container.ciphertext);
  if (!nonce.length || !tag.length || !ciphertext.length) throw new Error('AES 密文容器字段缺失');
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);
  return gcm(keyBytes, nonce).decrypt(combined);
}

export async function eciesDecryptResponse(base64Payload: string, privateKeyHex: string, debug = false) {
  try {
    let rawB64 = base64Payload.trim().replace(/[\s\n\r]/g, '');
    if (rawB64.startsWith('{')) {
      const obj = JSON.parse(rawB64);
      rawB64 = (obj._encrypted || obj.encrypted || obj.data || rawB64).replace(/[\s\n\r]/g, '');
    }
    // 💡 eciesjs（含完整 secp256k1 实现）+ Buffer polyfill 体量大且仅加密响应解密这一
    //    低频路径需要：动态 import 惰性加载（loader 自带模块缓存），移出首屏主 chunk
    const [{ decrypt }, { Buffer }] = await Promise.all([import('eciesjs'), import('buffer')]);
    const decryptedBuffer = decrypt(privateKeyHex, Buffer.from(rawB64, 'base64'));
    let result = (decryptedBuffer as any).toString('utf8');
    if (/^[\d,]+$/.test(result)) {
      result = Buffer.from(result.split(',').map(Number)).toString('utf8');
    }
    return result;
  } catch (err: any) {
    const hint = `ECIES 解密失败 (${err?.message || err})：解密私钥与代理端加密所用公钥不匹配。请检查是否使用与签名来源配套的 ECIES 私钥 —— 静态签名 → 静态 ECIES 私钥；临时签名（getTempKey）→ 同一份响应中的临时 ECIES 私钥，且密钥未过期。`;
    throw new Error(hint);
  }
}

// ==================== 会话缓存与惰性握手（零预备请求策略） ====================

/**
 * 🔮 跨实例共享会话缓存（模块级，按节点信标 hostKey 归档）：
 * 面板内多个组件（任务/文件/终端/Argo 等）各自 new AgentClient，原先每个实例都要
 * 独立跑一遍 /api/baseinfo 握手。现改为：任一实例握手成功后把会话要素写入此处，
 * 其余新实例在可信窗口内直接种子化复用，首个请求零预备直达。
 * 仅存内存（不落盘），页面刷新即清零；过期由 safeFetch 惰性重握手自愈兜底。
 */
interface SharedNodeSession {
  baseinfo: BaseInfo;
  sessionKeyB64?: string;
  agentVersion?: string;
  plaintextMode: boolean;
  plainAuthMode: boolean;
  fetchedAt: number;
}
const sharedSessionCache = new Map<string, SharedNodeSession>();
const SHARED_SESSION_CACHE_MAX = 48;

/**
 * 上次握手/同步的新鲜度信任窗口（毫秒）。
 * createClientForNode 按 node.lastConnected（最近一次成功同步=真实回包）预热会话：
 * 窗口内信任 baseinfo 缓存（含 session_key/noise_key），窗口外回退到每次真实握手。
 * 窗口内的最大风险是节点侧发生密钥轮换 —— 由 safeFetch 的惰性补握手自愈兜底，
 * 代价仅为多一次透明重试，不阻塞不报错。
 */
export const BASEINFO_TRUST_TTL_MS = 5 * 60_000;

/** getBaseInfo({ maxAgeMs }) 允许的最大缓存信任期，防止调用方传入过大窗口放大密钥轮换风险 */
const BASEINFO_MAX_TRUST_MS = BASEINFO_TRUST_TTL_MS;

/** 🏷 错误标记：目标端点直接调用时发现会话缺失/过期无法解密 —— 可经重拉 baseinfo 自愈 */
function markSessionNeeded(err: Error): Error {
  (err as any).sessionNeeded = true;
  return err;
}

function saveSharedSession(hostKey: string, entry: SharedNodeSession): void {
  if (!hostKey) return;
  sharedSessionCache.set(hostKey, entry);
  // 简易容量淘汰：Map 迭代序即插入序，超限时淘汰最旧归档
  if (sharedSessionCache.size > SHARED_SESSION_CACHE_MAX) {
    const oldest = sharedSessionCache.keys().next().value;
    if (oldest !== undefined) sharedSessionCache.delete(oldest);
  }
}

/** 查询节点的共享会话归档（可信窗口判断交由调用方按 fetchedAt 决定） */
export function getSharedNodeSession(hostKey: string): SharedNodeSession | null {
  return sharedSessionCache.get(hostKey) || null;
}

// ==================== 核心类 ====================

export interface AgentClientOptions {
  domain: string;
  eciesPrivateKey?: string;
  ecdsaPrivateKey?: string;
  headers?: Record<string, string>;
  timeout?: number;
  fetch?: typeof globalThis.fetch;
  Encryption?: boolean;
  /**
   * 🔧 指定中转站点（如 AI 助手"用第二个中转刷新该节点"场景）：
   * 跳过随机调度直接使用该中转；仍受 PHP 反代节点直连与"自中转剔除"约束
   */
  forceProxy?: string;
  /**
   * 节点级中转模式（NodeForm 单节点三态开关）：
   * auto=跟随全局（缺省）；force=强制走中转池（越过全局开关，证书无效的 HTTPS 节点用）；
   * direct=强制直连（即使全局中转开启）。forceProxy 单次显式指令优先级最高。
   */
  relayMode?: NodeRelayMode;
}

export class AgentClient {
  private readonly baseURL: string;
  /** PHP 反代节点标记：域名形如 https://front.host/#target.host/k.php（带 #），已完成一次反代，不再接受第二层中转 */
  private readonly isPhpProxyNode: boolean;
  /** 🔧 指定中转站点前缀（可选，绕过随机调度） */
  private readonly forceProxy?: string;
  /** 节点级中转模式：auto 跟随全局 / force 强制中转 / direct 强制直连（公开只读，供 upload-chunk 决策分块大小） */
  readonly relayMode: NodeRelayMode;
  private ecdsaSkPem?: string;
  private eciesSkPem?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly timeout: number;
  readonly Encryption: boolean;
  private sessionKey?: Uint8Array;
  /** 密钥轮换恢复：本轮是否已重拉过 baseinfo（成功请求后复位），防循环 */
  private keyRefreshedInFlight: boolean = false;
  /** 会话补握手单飞：并发请求（如打开任务面板的 6 个并行读取同时失败）只触发一次真实 baseinfo 拉取 */
  private sessionRefreshing?: Promise<BaseInfo>;
  /** 实例内缓存的最近一次 baseinfo 回包：惰性握手与 getBaseInfo({ maxAgeMs }) 缓存读取共用 */
  private baseinfoCache?: { info: BaseInfo; fetchedAt: number };
  /** 共享会话缓存归档键：baseURL + PHP 反代目标（x-target-host），同源不同后端的节点不互相污染 */
  private readonly hostKey: string;
  /**
   * 节点 DEBUG 模式：当节点回应包携带 x-encrypted: false 时置位
   * (docs/API.MD 第十节 x-encrypted 模式位规范：false 仅属于 DEBUG 模式)。
   * DEBUG 节点认证形同虚设，后续与该节点的全部通信走明文，不再包装 ECDSA 签名头与 AES 加密体。
   */
  private plaintextMode: boolean = false;

  /**
   * 生产明文认证模式（PHP 独有，docs/API.MD 第十节 x-encrypted: plain）：
   * 节点验签照常（ECDSA 签名头强制），但服务端恒不下发 session_key，
   * 因此请求体改发明文 JSON（不再 AES 加密、不设 X-AES-Encrypted），响应 body 明文直出。
   * 识别后照常签名，请求/响应均按明文处理（与 DEBUG 的 plaintextMode 不同：签名仍生效）。
   */
  private plainAuthMode: boolean = false;

  /** 查询当前节点是否处于 DEBUG 模式（x-encrypted: false，旧语义名保留兼容） */
  get isPlaintextMode(): boolean {
    return this.plaintextMode;
  }

  /** 查询当前节点是否处于生产明文认证模式（x-encrypted: plain，仅 PHP 版本会出现） */
  get isPlainAuthMode(): boolean {
    return this.plainAuthMode;
  }

  /** 代理端版本：来自 baseinfo 响应与 x-agent-version 响应头（先到先得，用于特性路由） */
  private agentVersionHint?: string;

  /** 已知代理端版本快照：可由预热会话/任意响应头得知，无需先行握手；未知返回 undefined */
  get knownAgentVersion(): string | undefined {
    return this.agentVersionHint;
  }

  /** 是否 PHP 代理：PHP 独有路由（如 POST /api/file/delete）的判定依据 */
  get isPhpAgent(): boolean {
    return !!this.agentVersionHint && this.agentVersionHint.toLowerCase().includes('php');
  }

  constructor(options: AgentClientOptions) {
    // 支持 "xx.cc#aa.bb" 或 "https://xx.cc#aa.bb/prefix/path" 形式：
    // 请求发往 xx.cc（# 后的路径部分拼入 baseURL），主机部分注入 x-target-host 头
    const [cleanDomain, frag] = options.domain.split("#", 2);
    const rawDomain = cleanDomain.replace(/\/+$/, "").trim();
    let base = /^https?:\/\//i.test(rawDomain) ? rawDomain : `http://${rawDomain}`;
    let tHost = "";
    if (frag?.trim()) {
      const f = frag.trim().replace(/^\/+|\/+$/g, "");
      const slash = f.indexOf("/");
      tHost = slash === -1 ? f : f.slice(0, slash);
      const tPath = slash === -1 ? "" : f.slice(slash);
      if (tPath) base += tPath;
    }
    this.baseURL = base;
    // 共享会话缓存归档键：同源不同 PHP 反代目标（x-target-host）视为不同节点归档，避免会话污染
    this.hostKey = base + (tHost ? `#${tHost}` : '');
    this.isPhpProxyNode = options.domain.includes("#");
    this.forceProxy = options.forceProxy?.trim() || undefined;
    this.relayMode = options.relayMode ?? 'auto';
    this.eciesSkPem = options.eciesPrivateKey;
    this.ecdsaSkPem = options.ecdsaPrivateKey;
    // ⏱ 25s: 无 gmp 主机的 ECIES(BCMath) 响应加密实测 p50≈15s/p90≈17s, 10s 会大面积误杀
    this.timeout = options.timeout ?? 25_000;
    this.defaultHeaders = { "Content-Type": "application/json", ...options.headers };
    if (tHost) this.defaultHeaders["x-target-host"] = tHost;
    this.Encryption = options.Encryption ?? true;
  }

  /**
   * 智能中传调度：选出中转站点（返回站点前缀，如 https://relay.example.com；不可用则返回 null 直连）。
   * 判定统一走 proxy-health.resolveOutboundRoute：
   * - HTTPS 页面 + http 目标：强制经 HTTPS 中转（覆盖 PHP 反代直连 / relayMode='direct'），无可用中转抛 denied 错误；
   * - 其它场景：PHP 反代节点直连 > forceProxy > relayMode（direct/force）> 全局语义（与旧行为一致）。
   */
  private pickProxyTunnel(url: string): string | null {
    const route = resolveOutboundRoute(url, {
      relayMode: this.relayMode,
      forceProxy: this.forceProxy,
      isPhpProxyNode: this.isPhpProxyNode,
    });
    if (route.mode === 'denied') {
      const err = new Error(route.message) as Error & { code?: string };
      err.code = route.code;
      throw err;
    }
    return route.mode === 'relay' ? route.base : null;
  }

  /**
   * 状态页上报：POST {phpUrl}?token=...，text/plain 简单请求绕过 CORS 预检。
   * 载荷两种形态：
   * - StatusPageNodeSummary[]（useNodes 自动推送，仅节点名单）；
   * - { nodes, proxies }（Setting 大保存/手动同步的合并信封，proxies 为全局中转站点池）。
   * 节点摘要中的 relayMode 仅在不跟随全局（force/direct）时输出，供监控站按字段选择路由。
   */
  static async uploadStatusPage(
    phpUrl: string,
    token: string,
    nodesSummary: StatusPageNodeSummary[] | { nodes: StatusPageNodeSummary[]; proxies: string[] }
  ): Promise<any> {
    const targetUrl = new URL(phpUrl);
    targetUrl.searchParams.set('token', token);

    const response = await fetch(targetUrl.toString(), {
      method: 'POST',
      // 💡 ✨【核心破局点】：将 json 换成 text/plain 纯文本简单请求
      // 这样可以彻底消灭浏览器的 OPTIONS 预检，无视并绕过 ByetHost 空间的网关拦截网
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify(nodesSummary)
    });

    if (!response.ok) {
      throw new Error(`上报失败 (HTTP ${response.status}): ${response.statusText}`);
    }
    
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return { status: 'success', raw: text };
    }
  }

  /**
   * 认证 JSON 响应体解密路由（docs/API.MD 十二，按端点与代理版本自适应）：
   * - /api/baseinfo：恒为 ECIES（密钥分发握手；静态签名→静态公钥 / 临时签名→临时公钥）
   * - agent ≥ 0.5.6 其余端点：AES-256-GCM(session_key)，容器 Base64(JSON{nonce,tag,ciphertext})
   * - agent < 0.5.6 其余端点：ECIES（旧代理行为不变）
   * 版本未知时优先尝试 AES（session_key 在手 + 容器结构嗅探），失败回落 ECIES；
   * 已知 0.5.6+ 且响应声明加密但 session_key 缺失/解密失败时，给出"版本需成对升级/会话刷新"明确提示。
   */
  private async decryptEncryptedJson(
    rawText: string,
    opts: { isEncryptedHeader: boolean; isBaseInfoEndpoint: boolean }
  ): Promise<string> {
    if (this.plaintextMode) return rawText;
    // 防御自愈特征嗅探：明文不以 { 开头且形似标准 Base64 密文（CORS 隐藏响应体场景）
    const looksLikeCipher = /^[A-Za-z0-9+/=]{100,}$/.test(rawText.trim()) && !rawText.trim().startsWith('{');
    if (!opts.isEncryptedHeader && !looksLikeCipher) return rawText;

    const versionAtLeastSessionAes = !this.agentVersionHint || isVersionAtLeast(this.agentVersionHint, AGENT_SESSION_AES_VERSION);
    const knownSessionAesAgent = !!this.agentVersionHint && isVersionAtLeast(this.agentVersionHint, AGENT_SESSION_AES_VERSION);
    const sessionAesHint = 'session_key 解密失败：该节点为 0.5.6+，响应使用 baseinfo 下发的 session_key 加密。'
      + '可能原因：会话密钥已被服务端轮换（临时密钥过期）或面板与 Agent 版本未成对升级，请重连节点刷新会话。';

    // 已知 0.5.6+ 节点且响应已加密，但当前会话没有 session_key：直接给出明确指引，不误入 ECIES 报错
    // 🏷 该错误可由重拉 baseinfo 自愈（惰性握手），标记后交由 safeFetch 自动恢复
    if (!opts.isBaseInfoEndpoint && knownSessionAesAgent && opts.isEncryptedHeader && !this.sessionKey) {
      throw markSessionNeeded(new Error('节点为 0.5.6+ 且响应已加密，但当前会话缺少 session_key：请重连节点完成 baseinfo 握手后再操作'));
    }

    // 0.5.6+ 主路径（baseinfo 除外）：AES-256-GCM(session_key)
    if (!opts.isBaseInfoEndpoint && this.sessionKey && versionAtLeastSessionAes) {
      try {
        return await aesGcmDecryptResponse(rawText, this.sessionKey);
      } catch (aesErr) {
        // 🔄 共享会话救急：另一实例（后台守护/其它面板）刚补握过手时，agent 的响应已改用
        //    共享归档里更新的 session_key 加密（旧键请求仍被接受、新键加密响应），先试共享键
        //    解密——命中即免一轮 baseinfo 重握手与请求重放（POST/DELETE 重放会撞 409/404 副作用冲突）
        if (this.hostKey) {
          const shared = getSharedNodeSession(this.hostKey);
          if (shared?.sessionKeyB64) {
            try {
              const sharedKeyBytes = b64ToBytes(shared.sessionKeyB64);
              const text = await aesGcmDecryptResponse(rawText, sharedKeyBytes);
              this.sessionKey = sharedKeyBytes;
              return text;
            } catch { /* 共享键也不匹配，走原有 sessionNeeded 流程 */ }
          }
        }
        if (knownSessionAesAgent && opts.isEncryptedHeader) throw markSessionNeeded(new Error(sessionAesHint));
        // 版本未知 / 盲测误判：回落 ECIES 继续尝试
      }
    }

    // ECIES 路径（baseinfo 握手 / < 0.5.6 旧代理 / 版本未知的回落）
    if (this.eciesSkPem) {
      try {
        return await eciesDecryptResponse(rawText, this.eciesSkPem);
      } catch (decryptErr: any) {
        // 仅当 Header 明确声明加密却解密失败时才抛出异常；如果是盲测误判，则保持原样输出
        // 🏷 解密失败 = 会话密钥缺失/过期（服务端轮换），可经重拉 baseinfo 取新密钥自愈
        if (opts.isEncryptedHeader) throw markSessionNeeded(decryptErr instanceof Error ? decryptErr : new Error(String(decryptErr)));
      }
    }
    return rawText;
  }

  /** 按签名协议执行一次请求（组装字节顺序：先 AES 加密、后签名实际发送的字节） */
  private async doFetch(
    url: string,
    options: RequestInit & { responseType?: 'text' | 'blob' },
    timeoutMs?: number
  ): Promise<{ res: Response; data: any }> {
    const headers: Record<string, string> = { ...this.defaultHeaders, ...(options.headers as Record<string, string>) };
    let body = options.body;
    // 1. 先加密：AES 体加密必须在签名之前完成，签名针对实际发送的密文字节。
    //    生产明文认证模式（plainAuthMode）与服务端一致：恒无 session_key，请求体明文直发
    if (body && this.sessionKey && this.Encryption && !this.plaintextMode && !this.plainAuthMode) {
      body = await aesGcmEncrypt(body as string, this.sessionKey);
      headers["x-aes-encrypted"] = "true";
    }
    // 2. 后签名：签实际发送的字节（密文字符串 / 明文 JSON 体 / 无体 = sha256("")）
    if (!this.plaintextMode && this.ecdsaSkPem) {
      const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(0);
      Object.assign(headers, await generateAuthHeaders(
        this.ecdsaSkPem, (options.method ?? 'GET').toUpperCase(), getSignPath(url), bodyBytes
      ));
    }

    let finalUrl = url;
    const proxyBase = this.pickProxyTunnel(url);
    if (proxyBase) {
      finalUrl = `${proxyBase}/kisamaproxy/${url}`;
    }

    const controller = new AbortController();
    const effectiveTimeout = timeoutMs ?? this.timeout;
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);
    // 调用方可选 signal（如升级弹窗关闭时取消在飞的探测下载）：fetch 只接受一个 signal，
    // 故把外部 abort 转发进超时控制器；finally 摘除监听，避免长命 signal 累积监听器。
    const externalSignal = options.signal || undefined;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const res = await fetch(finalUrl, { ...options, headers, body, signal: controller.signal });
      if (options.responseType === 'blob') return { res, data: await res.blob() };

      let rawText = await res.text();

      // 0. 节点运行模式嗅探（docs/API.MD 第十节 x-encrypted 模式位规范）：
      //    x-encrypted: false ⇒ 节点处于 DEBUG 模式（认证形同虚设），永久切换为明文直连模式。
      //    规范下 false 仅属于 DEBUG（生产模式任何响应都不得发送 false），首个响应即可信，
      //    无需等待签名协议落定 —— DEBUG 节点 baseinfo 可能缺失 session_key，若等协议落定
      //    才置位明文模式，会被调用方的 session_key 门禁误判为验签失败（死锁）。
      const rawEncryptedHeader = res.headers.get("x-encrypted") || res.headers.get("X-Encrypted");
      if (rawEncryptedHeader === "false") {
        this.plaintextMode = true;
        console.info(`[AgentClient] 节点 ${this.baseURL} 处于 DEBUG 模式 (x-encrypted: false)，后续通信切换为明文模式（不再签名/加密）`);
      }
      // 🌟 生产明文认证模式（PHP 独有）：服务端恒不下发 session_key，请求体明文直发
      if (rawEncryptedHeader === "plain") {
        this.plainAuthMode = true;
        console.info(`[AgentClient] 节点 ${this.baseURL} 处于生产明文认证模式 (x-encrypted: plain)：签名保持，请求/响应均明文直发（无 session_key，不 AES 加密）`);
      }
      // 记录代理端版本（PHP 无条件发送该头，其余版本加密响应携带），供 PHP 独有路由判定
      const agentVersionHeader = res.headers.get("x-agent-version") || res.headers.get("X-Agent-Version");
      if (agentVersionHeader && !this.agentVersionHint) {
        this.agentVersionHint = agentVersionHeader;
      }

      // 1. 标准判定：从 Header 读取
      const isEncryptedHeader = rawEncryptedHeader === "true";

      // 2. 响应解密路由（docs/API.MD 十二）：按端点与代理版本在 ECIES 与 AES(session_key) 间自适应
      if (!this.plaintextMode && (isEncryptedHeader || this.eciesSkPem || this.sessionKey)) {
        rawText = await this.decryptEncryptedJson(rawText, {
          isEncryptedHeader,
          isBaseInfoEndpoint: getSignPath(url).endsWith('/api/baseinfo'),
        });
      }

      return { res, data: rawText };
    } catch (err: any) {
      if (err.name === 'AbortError') {
        // 外部主动取消：原样上抛 AbortError（调用方据此静默收尾，不当成超时诊断）
        if (externalSignal?.aborted) throw err;
        throw new Error(`请求超时 (${effectiveTimeout}ms): ${url}`);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async safeFetch(
    url: string,
    options: RequestInit & { responseType?: 'text' | 'blob' } = {},
    timeoutMs?: number
  ): Promise<{ res: Response; data: any }> {
    // baseinfo 自身请求不触发密钥轮换恢复（避免嵌套刷新循环）
    const isBaseInfoCall = (() => { try { return new URL(url).pathname.endsWith('/api/baseinfo'); } catch { return false; } })();
    const canSign = !this.plaintextMode && !!this.ecdsaSkPem;

    // 🔀 会话自愈循环（零预备请求策略核心）：不预热 /api/baseinfo，直接打目标端点。
    // 最多两轮 —— 首轮失败若属于「会话缺失/过期无法解密」（sessionNeeded 标记），单飞补握手
    // 一次（并发请求共享同一次拉取）后重试；其它错误（含 baseinfo 自身）原样上抛。
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: Response;
      let data: any;
      try {
        ({ res, data } = await this.doFetch(url, options, timeoutMs));
      } catch (err: any) {
        if (attempt === 0 && (err as any)?.sessionNeeded && !isBaseInfoCall) {
          try {
            await this.refreshSessionOnce();
          } catch (refreshErr: any) {
            // 补握手失败 = 更可诊断的真实原因（超时/网络 = 离线；验签/解密 = 密钥配置），
            // 让位抛出：调用方可直接据此判离线，无需再原地挂满一轮重试超时。
            throw refreshErr instanceof Error ? refreshErr : new Error(String(refreshErr));
          }
          continue;
        }
        throw err;
      }
      if (res.ok) this.keyRefreshedInFlight = false;

      // ── 旧版 agent 识别（≤0.4.7 白名单"静默验签失败"）──
      // 旧版 /api/baseinfo 是验签失败匿名放行白名单：签名无效时也返回 HTTP 200，但响应
      // 明文且剔除 session_key 等动态密钥（非 401，401 分支捕获不到）。面板 0.6.0 起不再
      // 兼容旧协议，此处不做降级重试，直接给出升级指引。
      // （canSign 在 doFetch 前计算，此处必须复核 !this.plaintextMode：DEBUG 节点首个响应
      //   已携带 x-encrypted: false 置位明文模式，缺 session_key 属正常，不得误入本分支）
      if (res.ok && canSign && !this.plaintextMode && isBaseInfoCall) {
        let parsed: any = null;
        try { parsed = typeof data === 'string' ? JSON.parse(data) : null; } catch { parsed = null; }
        const isBaseInfoShape = !!parsed && typeof parsed === 'object' && ('arch' in parsed || 'os' in parsed);
        if (isBaseInfoShape && !parsed.session_key) {
          // 🌟 生产明文认证模式（x-encrypted: plain，PHP 独有）：服务端恒不下发 session_key
          //（docs/API.MD 第十节），缺 session_key 属正常；plain 头本身即"已认证"（验签通过才回 plain）。
          if (this.plainAuthMode) return { res, data };
          // 现行 agent ECDSA 密钥配置错误时同样表现为 200 无 session_key，按版本号区分两种原因：
          const ver = typeof parsed.version === 'string' ? parsed.version : '';
          if (ver && !isVersionAtLeast(ver, MIN_SUPPORTED_AGENT_VERSION)) {
            throw new Error(`该节点运行旧版 Agent（${ver}），面板 0.6.0 起已停止支持且无法连接，请手动升级 Agent 至 ${MIN_SUPPORTED_AGENT_VERSION} 以上`);
          }
          // 按模式位规范：带签名请求拿不到 session_key 且响应头未声明 DEBUG（false）
          // → 生产模式验签未通过（ECDSA 被拒 / 密钥不匹配），绝不置位明文模式（防误降级）。
          const resHeader = res.headers.get("x-encrypted") || res.headers.get("X-Encrypted");
          if (resHeader === "false") {
            console.warn(`[AgentClient] 节点 ${this.baseURL} 返回 x-encrypted: false 却缺失 session_key：旧版违规实现，请升级代理端`);
          } else {
            console.warn(`[AgentClient] 节点 ${this.baseURL} 签名被拒绝（baseinfo 匿名放行且无 session_key）：请检查 ECDSA/ECIES 密钥配置，或 Agent 版本过旧（≤0.4.7）`);
          }
          // 保持原响应返回（匿名 baseinfo 数据仍可供 UI 展示基础信息，session_key 门禁交由调用方把关）
        }
      }
      // ── 密钥轮换恢复（agent 0.4.8：tempkey 过期会轮换 session_key）──
      // 遇 401 且此前启用过 AES 体加密（缓存有 session_key）时，作废缓存 session_key、
      // 重拉 baseinfo 取新密钥后重试一次（每轮仅一次，防循环）。
      if (
        res.status === 401 && canSign && !isBaseInfoCall &&
        !this.keyRefreshedInFlight && this.sessionKey
      ) {
        this.keyRefreshedInFlight = true;
        this.sessionKey = undefined;
        try { await this.refreshSessionOnce(); } catch { /* 刷新失败则按原错误返回 */ }
        const retry = await this.doFetch(url, options, timeoutMs);
        if (retry.res.ok) this.keyRefreshedInFlight = false;
        return retry;
      }

      // ── 0.5.6 session_key 轮换恢复（docs/API.MD 十二）──
      // 签名与 session_key 无关：服务端轮换后签名仍验通过，但请求体 AES 解密失败，
      // agent 返回 400 "AES Decrypt failed"（非 401）。作废缓存 session_key、重拉
      // baseinfo 取新密钥后重试一次（doFetch 会对重试请求体用新密钥重新加密）。
      if (
        res.status === 400 && canSign && !isBaseInfoCall &&
        !this.keyRefreshedInFlight && this.sessionKey &&
        typeof data === 'string' && data.includes('AES Decrypt failed')
      ) {
        this.keyRefreshedInFlight = true;
        this.sessionKey = undefined;
        try { await this.refreshSessionOnce(); } catch { /* 刷新失败则按原错误返回 */ }
        const retry = await this.doFetch(url, options, timeoutMs);
        if (retry.res.ok) this.keyRefreshedInFlight = false;
        return retry;
      }

      return { res, data };
    }
    // 理论不可达（循环内所有分支均已 return）
    throw new Error('safeFetch 重试上限意外穿透');
  }

  /** 会话补握手单飞：并发请求（如任务面板 6 个并行读取同时解密失败）共享同一次 baseinfo 拉取 */
  private refreshSessionOnce(): Promise<BaseInfo> {
    if (!this.sessionRefreshing) {
      this.sessionRefreshing = this.getBaseInfo().finally(() => {
        this.sessionRefreshing = undefined;
      });
    }
    return this.sessionRefreshing;
  }

  // 💡 【彻底修复 vue-tsc 编译隐患】：移除了可选问号，转为标准的确定性公共方法
  destroy(): void {          
    this.sessionKey = undefined;
  }

  // private async request<T>(method: string, path: string, body?: unknown, queryParams?: Record<string, string | number | boolean>): Promise<T> {
  //   const url = new URL(`${this.baseURL}${path}`);
  //   if (queryParams) Object.entries(queryParams).forEach(([k, v]) => url.searchParams.set(k, String(v)));
  //   const { data } = await this.safeFetch(url.toString(), { method, body: body ? JSON.stringify(body) : undefined });
  //   try { return JSON.parse(data) as T; } catch { return data as unknown as T; }
  // }
  // src/lib/agent-client.ts 内部对应的 request 方法
  private async request<T>(method: string, path: string, body?: unknown, queryParams?: Record<string, string | number | boolean>, opts?: { timeoutMs?: number }): Promise<T> {
    const url = new URL(`${this.baseURL}${path}`);
    if (queryParams) Object.entries(queryParams).forEach(([k, v]) => url.searchParams.set(k, String(v)));
    const { res, data } = await this.safeFetch(url.toString(), { method, body: body ? JSON.stringify(body) : undefined }, opts?.timeoutMs);

    // 🌟 只有 HTTP 2xx 才视为成功：4xx/5xx 一律抛 AgentAPIError，防止错误响应体
    //    （如 404 "Endpoint context route not found"）被调用方当成功结果渲染出 NaN/undefined
    if (!res.ok) {
      throw new AgentAPIError(extractErrorMessage(data, res.status), res.status, data);
    }

    try {
      return JSON.parse(data) as T;
    } catch (parseErr: any) {
      // 💡 ✨【核心新增：解密成果动态嗅探器】：如果能走到这里，说明 safeFetch 没有报错，密文已经成功解开了！
      // 💡 仅开发环境输出：完整响应原文含业务数据，生产环境打 console 还有序列化与内存驻留开销
      if (import.meta.env.DEV) {
        console.group('%c🔍 [ECIES 响应体解密成果嗅探]', 'color: #ec4899; font-weight: bold; font-size: 12px;');
        console.log('%c1. 解密出来的文本原文 (Raw Text):', 'color: #2563eb; font-weight: bold;', data);
        console.log('%c2. 文本长度 (Length):', 'color: #7c3aed;', data?.length);
        console.error('❌ 3. JSON 格式化崩溃原因:', parseErr?.message);
        console.groupEnd();
      }

      return data as unknown as T;
    }
  }
  /**
   * 🔮 预置会话（工厂与重连复用场景）：把可信的旧 baseinfo / 模式位 / 版本直接种入实例，
   * 后续请求若会话仍有效则零握手直达；密钥已轮换时由 safeFetch 惰性补握手自愈兜底。
   * baseinfo 缺 session_key 且无明文模式标记时（不可信种子）仅作为展示缓存，不落共享归档。
   */
  seedSession(seed: {
    baseinfo?: BaseInfo | null;
    sessionKeyB64?: string;
    agentVersion?: string;
    plaintextMode?: boolean;
    plainAuthMode?: boolean;
    fetchedAt?: number;
  }): void {
    const fetchedAt = seed.fetchedAt ?? Date.now();
    const info = seed.baseinfo;
    const isUsableBaseinfo = !!info && typeof info === 'object' && ('arch' in info);
    if (seed.sessionKeyB64) {
      try { this.sessionKey = b64ToBytes(seed.sessionKeyB64); } catch { /* 非法种子忽略 */ }
    } else if (isUsableBaseinfo && info!.session_key) {
      try { this.sessionKey = b64ToBytes(info!.session_key); } catch { /* 非法种子忽略 */ }
    }
    if (isUsableBaseinfo && info!.version) this.agentVersionHint = info!.version;
    else if (seed.agentVersion) this.agentVersionHint = seed.agentVersion;
    if (seed.plaintextMode) this.plaintextMode = true;
    if (seed.plainAuthMode) this.plainAuthMode = true;
    if (isUsableBaseinfo) this.baseinfoCache = { info: info!, fetchedAt };
  }

  /** 会话要素落账：成功拿到 baseinfo 后同步实例状态、实例缓存与跨实例共享归档 */
  private absorbBaseinfo(res: BaseInfo): void {
    if (res.session_key) this.sessionKey = b64ToBytes(res.session_key);
    if (res.version) this.agentVersionHint = res.version;
    this.baseinfoCache = { info: res, fetchedAt: Date.now() };
    if (typeof res === 'object' && res !== null && ('arch' in res || 'os' in res)) {
      saveSharedSession(this.hostKey, {
        baseinfo: res,
        sessionKeyB64: res.session_key,
        agentVersion: res.version || this.agentVersionHint,
        plaintextMode: this.plaintextMode,
        plainAuthMode: this.plainAuthMode,
        fetchedAt: Date.now(),
      });
    }
  }

  /**
   * 🔀 节点信息获取（零预备请求策略的「读」路径）：
   * - 不传 maxAgeMs（缺省）：恒走网络实时握手/刷新（语义与旧版一致，状态探测/版本比对类调用方使用）；
   * - 传 maxAgeMs：先查实例缓存（工厂已按 node.lastConnected 预热），命中即零网络返回，
   *   未命中再查跨实例共享归档（同节点其它面板刚握手过），仍可用后直接种入实例并返回；
   *   两级都过期/缺失才走网络。命中缓存时同样恢复 session_key/版本/模式位，保证后续请求直接可用。
   */
  async getBaseInfo(opts?: { maxAgeMs?: number }): Promise<BaseInfo> {
    const maxAgeMs = Math.max(0, Math.min(opts?.maxAgeMs ?? 0, BASEINFO_MAX_TRUST_MS));
    if (maxAgeMs > 0) {
      const now = Date.now();
      const cached = this.baseinfoCache;
      if (cached?.info && now - cached.fetchedAt < maxAgeMs) {
        if (cached.info.session_key) this.sessionKey = this.sessionKey || b64ToBytes(cached.info.session_key);
        if (cached.info.version && !this.agentVersionHint) this.agentVersionHint = cached.info.version;
        return cached.info;
      }
      const shared = getSharedNodeSession(this.hostKey);
      if (shared?.baseinfo && now - shared.fetchedAt < maxAgeMs) {
        this.seedSession({ ...shared, fetchedAt: shared.fetchedAt });
        return shared.baseinfo;
      }
    }
    const res = await this.request<BaseInfo>("GET", "/api/baseinfo");
    this.absorbBaseinfo(res);
    return res;
  }
  async getStatus(): Promise<SystemStatus> { return this.request<SystemStatus>("GET", "/api/status"); }
  /** 动态升级状态（docs/API.MD 端点 33，agent 0.7.3+；旧版返回 404） */
  async getUpgradeStatus(opts?: { timeoutMs?: number }): Promise<UpgradeStatusResponse> {
    return this.request<UpgradeStatusResponse>("GET", "/api/upgrade", undefined, undefined, opts);
  }
  /**
   * 触发管理器切换新版本（docs/API.MD 端点 34，agent 0.7.3+，仅静态密钥签名可用）。
   * url 模式由 agent 自行下载（服务端最长 600s），调用方可传 timeoutMs 放宽单次请求超时。
   */
  async triggerUpgrade(data: UpgradeTriggerRequest, opts?: { timeoutMs?: number }): Promise<UpgradeTriggerResponse> {
    return this.request<UpgradeTriggerResponse>("POST", "/api/upgrade", data, undefined, opts);
  }
  async exec(cmd: string | ExecRequest): Promise<ExecResponse> { return this.request<ExecResponse>("POST", "/api/exec", typeof cmd === "string" ? { cmd } : cmd); }
  async listFiles(path: string, recursive = false): Promise<FileListResponse> { return this.request<FileListResponse>("POST", "/api/file/list", { path, recursive }); }
  async queryFileAuthority(paths: string[]): Promise<FileAuthQueryResponse> { return this.request<FileAuthQueryResponse>("POST", "/api/file/authority", { paths }); }
  async setFileAuthority(permissions: Record<string, string>, recursive = false): Promise<FileAuthSetResponse> { return this.request<FileAuthSetResponse>("PUT", "/api/file/authority", { permissions, recursive }); }
  async catFile(path: string): Promise<FileCatResponse> { return this.request<FileCatResponse>("POST", "/api/file/cat", { path }); }
  /**
   * 🚀 新增：裸二进制流分块上传接口 (完美兼容 /api/fileraw)
   * 元数据全部提取至 Header，Body 100% 直传原始二进制，零体积膨胀，支持中转加速隧道机制
   */
  async uploadFileRaw(data: FileUploadRawRequest): Promise<FileUploadRawResponse> {
    const url = `${this.baseURL}/api/fileraw`;
    
    // 1. 严格组装接口规范所要求的自定义元数据请求头
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "X-File-Path": encodeURIComponent(data.path),
      "X-File-Name": encodeURIComponent(data.filename),
      "X-Chunk-Id": String(data.chunk_id ?? 0),
      "X-Total-Chunks": String(data.total_chunks ?? 1),
    };
    if (this.defaultHeaders["x-target-host"]) {
      headers["x-target-host"] = this.defaultHeaders["x-target-host"];
    }

    // 2. 自动注入 ECDSA 签名认证头：/api/fileraw 裸流按两端约定固定签空 body（sha256("")），
    //    节点明文模式下跳过
    const canSign = !this.plaintextMode && !!this.ecdsaSkPem;
    const signHeaders = async (): Promise<Record<string, string>> => {
      if (!this.ecdsaSkPem) return {};
      return generateAuthHeaders(this.ecdsaSkPem, "POST", "/api/fileraw", new Uint8Array(0));
    };
    if (canSign) {
      Object.assign(headers, await signHeaders());
    }

    // 3. 完美兼容原有的智能中转加速隧道 (Proxy Tunnel) 调度机制
    let finalUrl = url;
    const proxyBase = this.pickProxyTunnel(url);
    if (proxyBase) {
      finalUrl = `${proxyBase}/kisamaproxy/${url}`;
    }

    // 4. 超时与控制器管理
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      // 5. 发起原生 Fetch 请求，Body 直接倾倒原始二进制流
      const res = await fetch(finalUrl, {
        method: "POST",
        headers,
        body: data.content as any,
        signal: controller.signal
      });
      let rawText = await res.text();

      // 6. 顺畅接入现有的 ECIES 密文响应流安全解密管道（同时嗅探节点运行模式）
      // 🌟 模式位规范 (docs/API.MD 第十节)：x-encrypted: false ⇒ 节点处于 DEBUG 模式
      const rawEncryptedHeader = res.headers.get("x-encrypted") || res.headers.get("X-Encrypted");
      if (rawEncryptedHeader === "false") {
        this.plaintextMode = true;
        console.info(`[AgentClient] 节点 ${this.baseURL} 处于 DEBUG 模式 (x-encrypted: false)，后续通信切换为明文模式（不再签名/加密）`);
      }
      // 🌟 生产明文认证模式（PHP 独有）：服务端恒不下发 session_key；fileraw 请求体本就是原始二进制，无需调整
      if (rawEncryptedHeader === "plain") {
        this.plainAuthMode = true;
        console.info(`[AgentClient] 节点 ${this.baseURL} 处于生产明文认证模式 (x-encrypted: plain)：签名保持，请求/响应均明文直发（无 session_key，不 AES 加密）`);
      }
      const isEncryptedHeader = rawEncryptedHeader === "true";
      // 0.5.6+ 响应解密路由（docs/API.MD 十二）：fileraw 的 JSON 响应同样按端点/版本自适应
      // （请求体裸流不加密的约定不变，机密性由传输层承担）
      if (!this.plaintextMode && (isEncryptedHeader || this.eciesSkPem || this.sessionKey)) {
        try {
          rawText = await this.decryptEncryptedJson(rawText, { isEncryptedHeader, isBaseInfoEndpoint: false });
        } catch (decryptErr) {
          if (res.ok) throw decryptErr;
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        if (!res.ok) {
          throw new AgentAPIError(extractErrorMessage(rawText, res.status), res.status, rawText);
        }
        throw new Error(`上传响应解析失败：${data.filename}`);
      }
      if (!res.ok) {
        throw new AgentAPIError(extractErrorMessage(parsed, res.status), res.status, parsed);
      }
      return parsed as FileUploadRawResponse;
    } catch (err: any) {
      if (err.name === 'AbortError') throw new Error(`二进制直传超时 (${this.timeout}ms): ${data.filename}`);
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  async downloadFile(path: string, opts?: { dlEnc?: boolean; signal?: AbortSignal }): Promise<{ headers: Record<string, string>, blob: Blob }> {
    // 🔐 0.6.1 下载加密契约 (docs/API.MD 下载加密小节): 请求带 x-dl-enc:1 opt-in, 文件
    // ≤ DOWNLOAD_ENCRYPT_MAX(缺省 4MiB) 的响应为 AES-GCM(session_key) 容器 (x-encrypted:
    // true) → 解密回原始字节; 超阈值 / 旧代理 / DEBUG 节点 → 原始字节直返。一律按
    // x-encrypted 响应头分支, 旧代理零适配。
    // ⚠️ CORS 缺口（2026-11 真机定位）：0.5.7→最新 agent 的 Access-Control-Allow-Headers
    //    白名单均未收录 x-dl-enc（agent.js CORS 段自 0.5.7 起未随 0.6.1 契约更新），浏览器
    //    预检被拒 → TypeError: Failed to fetch。故加密请求遇 TypeError 时自动降级裸流重试
    //    一次（不带该头全版本预检必过，0.6.1+ 不带 opt-in 头即返回原始字节）；调用方明确
    //    dlEnc:false（如热升级读文件头）则直接裸流，不付一次注定失败的预检。
    const attempt = (useEnc: boolean) => this.safeFetch(`${this.baseURL}/api/file/download`,
      { method: "POST", body: JSON.stringify({ path }), responseType: 'blob', headers: useEnc ? { 'x-dl-enc': '1' } : {}, signal: opts?.signal });
    let res, data;
    const wantEnc = opts?.dlEnc !== false;
    try {
      ({ res, data } = await attempt(wantEnc));
    } catch (err) {
      if (wantEnc && err instanceof TypeError) {
        ({ res, data } = await attempt(false));
      } else {
        throw err;
      }
    }
    if (!res.ok) throw new AgentAPIError(`Download failed`, res.status, data);
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const encHeader = headers['x-encrypted'] || headers['X-Encrypted'];
    if (encHeader === 'true' && !this.plaintextMode && !this.plainAuthMode) {
      if (!this.sessionKey) throw markSessionNeeded(new Error('加密下载响应但会话缺少 session_key：请重连节点刷新会话后重试'));
      const rawText = await (data as Blob).text();
      const bytes = await aesGcmDecryptResponseBytes(rawText, this.sessionKey);
      // 拷贝到新 Uint8Array (确持有独立 ArrayBuffer) 以满足 BlobPart 类型
      const out = new Uint8Array(bytes.length);
      out.set(bytes);
      return { headers, blob: new Blob([out]) };
    }
    return { headers, blob: data };
  }
  async deleteFiles(paths: string[]): Promise<FileDeleteResponse> {
    // 🌟 PHP 代理优先走 POST /api/file/delete（部分主机/网关禁用 DELETE 方法，
    // 路由效果与 DELETE /api/file 完全等价，docs/API.MD 三.10）；其余代理走标准 DELETE
    if (this.isPhpAgent) return this.deleteFilesPost(paths);
    return this.request<FileDeleteResponse>("DELETE", "/api/file", { paths });
  }
  async deleteFilesPost(paths: string[]): Promise<FileDeleteResponse> { return this.request<FileDeleteResponse>("POST", "/api/file/delete", { paths }); }
  async moveFiles(mappings: Record<string, string>): Promise<FileMoveResponse> { return this.request<FileMoveResponse>("PUT", "/api/file", mappings); }
  async copyFiles(mappings: Record<string, string>): Promise<FileMoveResponse> { return this.request<FileMoveResponse>("POST", "/api/file/cp", mappings); }
  async createDirectory(path: string): Promise<FileNewDirResponse> { return this.request<FileNewDirResponse>("POST", "/api/file/new", { path }); }
  async zipItems(path: string, items: string[], flat = false): Promise<FileZipResponse> { return this.request<FileZipResponse>("POST", "/api/file/zip", { path, items, flat }); }
  async unzipFile(path: string, destPath?: string, overwrite = true): Promise<FileUnzipResponse> {
    const body: Record<string, unknown> = { path, overwrite };
    if (destPath) body.dest_path = destPath;
    return this.request<FileUnzipResponse>("POST", "/api/file/unzip", body);
  }
  async getOneTimeTasks(): Promise<TaskListResponse> { return this.request<TaskListResponse>("GET", "/api/task/onetime"); }
  async setOneTimeTasks(tasks: string[]): Promise<TaskSetResponse> { return this.request<TaskSetResponse>("POST", "/api/task/onetime", tasks); }
  async getCronTasks(): Promise<CronListResponse> { return this.request<CronListResponse>("GET", "/api/task/cron"); }
  async setCronTasks(tasks: CronTask): Promise<CronSetResponse> { return this.request<CronSetResponse>("POST", "/api/task/cron", tasks); }
  async getTaskStatus(): Promise<TaskStatus> { return this.request<TaskStatus>("GET", "/api/task/status"); }
  async getOneTimeLogs(limit = 50): Promise<TaskLogResponse> { return this.request<TaskLogResponse>("GET", "/api/task/log/onetime", undefined, { limit }); }
  async getCronLogs(limit = 50): Promise<TaskLogResponse> { return this.request<TaskLogResponse>("GET", "/api/task/log/cron", undefined, { limit }); }
  async clearOneTimeLogs(): Promise<TaskLogClearResponse> { return this.request<TaskLogClearResponse>("DELETE", "/api/task/log/onetime"); }
  async clearCronLogs(): Promise<TaskLogClearResponse> { return this.request<TaskLogClearResponse>("DELETE", "/api/task/log/cron"); }
  async getLogSummary(): Promise<TaskLogSummary> { return this.request<TaskLogSummary>("GET", "/api/task/log/summary"); }
  async triggerOneTimeTasks(): Promise<TaskTriggerResponse> { return this.request<TaskTriggerResponse>("POST", "/api/task/onetime/execute"); }
  /**
   * 🎫 获取临时密钥对（临时授权第三方，如 AI Agent）
   * GET /api/tempkey?ttl=24&format=short —— 短格式：ecdsa 私钥为 64 位 hex 标量（API.MD 第十四节）
   * - 有效期内重复请求返回同一份密钥（幂等），过期后自动生成新密钥
   * - ttl 单位为小时：agent 0.6.9- 上限 168（7 天）、0.7.0+ 上限 8760（365 天），超范围代理端 422；
   *   本守卫只拦面板侧明显 bug，分版本上限由调用方按节点版本归一（node-meta.supportsLongTempKeyTtl）
   * - 兼容旧代理（<0.5.8）：忽略 format 参数返回 PKCS#8 PEM，面板侧 sanitizeKeyInput 自动转换
   * - 支持 MCP 的代理（0.7.2+）响应顶层额外返回扁平 mcp_token / mcp_expires_at（面板按字段是否存在判定，不校验版本号）
   */
  async getTempKey(ttl = 24): Promise<TempKeyResponse> {
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 8760) {
      throw new AgentAPIError(`ttl 超出范围 (1~8760)，收到: ${ttl}`, 422);
    }
    return this.request<TempKeyResponse>("GET", "/api/tempkey", undefined, { ttl, format: "short" });
  }

  /**
   * 🎫 切换为临时授权密钥对（必须与 /api/tempkey 返回的 ECDSA + ECIES 配套使用）
   * 原因：代理端响应会按签名来源选择 ECIES 公钥加密 —— 静态签名 → 静态公钥加密，
   * 临时签名 → 临时公钥加密。因此切换临时签名后，必须同步切换临时 ECIES 私钥解密，
   * 否则解密会报 "aes/gcm: invalid ghash tag"。
   * 注意：临时密钥过期后需重新 getTempKey 并再次调用本方法。
   */
  useTempKey(tempKey: TempKeyResponse): void {
    this.ecdsaSkPem = tempKey.ecdsa.private_key;
    this.eciesSkPem = tempKey.ecies.private_key;
  }

  /**
   * 🌐 查询临时隧道列表（内网映射）
   * GET /api/argo —— 返回当前全部存活中的 Cloudflare 快速隧道
   */
  async listArgoTunnels(): Promise<ArgoTunnelListResponse> {
    return this.request<ArgoTunnelListResponse>("GET", "/api/argo");
  }

  /**
   * 🌐 创建临时隧道（内网映射）
   * POST /api/argo —— 将指定端口转发为临时公网域名 https://<随机>.trycloudflare.com
   * @param port 隧道转发端口（1~65535），缺省时使用 agent 自身监听端口
   * @param duplicate 是否允许同一端口重复创建，默认 false
   */
  async createArgoTunnel(data: ArgoCreateRequest): Promise<ArgoCreateResponse> {
    return this.request<ArgoCreateResponse>("POST", "/api/argo", data);
  }

  /**
   * 🌐 删除临时隧道（内网映射）
   * DELETE /api/argo —— 停止隧道守护线程，公网域名立即失效
   * @param port 必填，要删除的隧道转发端口
   * @param tunnel_domain 同一端口存在多条隧道（duplicate 创建）时用于精确定位
   */
  async deleteArgoTunnel(data: ArgoDeleteRequest): Promise<ArgoDeleteResponse> {
    return this.request<ArgoDeleteResponse>("DELETE", "/api/argo", data);
  }

  /**
   * 🔗 绑定隧道的 shz.al 上报（agent 0.6.8+，py/js/java/java11 四端）
   * POST /api/argo/bind —— 给已启动的临时隧道绑定 shz.al 静默上报（复用 KMODE=2 协议）。
   * 名称/密钥缺省派生（KNAME-端口 / 名称+123）；绑定成功写入 KSTORE data.argobinds 并异步首次上报。
   * KMODE=1/2 自建隧道拒绝（409）；该端口已有其他绑定隧道拒绝（409）；重复绑定同一隧道 = 幂等重报。
   */
  async bindArgoShz(data: ArgoBindRequest): Promise<ArgoBindResponse> {
    return this.request<ArgoBindResponse>("POST", "/api/argo/bind", data);
  }

  /**
   * ✂️ 解绑隧道的 shz.al 上报（agent 0.6.8+）
   * DELETE /api/argo/bind —— 保留隧道本身，清绑定字段与 KSTORE 持久化条目，并后台删除远端 shz.al 记录
   * （删除失败静默，远端记录 7 天自然过期兜底）。目标隧道无绑定时 404。
   */
  async unbindArgoShz(data: ArgoUnbindRequest): Promise<ArgoBindResponse> {
    return this.request<ArgoBindResponse>("DELETE", "/api/argo/bind", data);
  }

  // ==================== Hub 中继（KMODE=3，agent 0.6.6+） ====================

  /**
   * 🛰️ 查询 hub 注册状态
   * GET /api/hub —— KMODE=3 静态实例与动态注册表全量快照；无注册时 enabled=false
   */
  async getHubStatus(): Promise<HubStatusResponse> {
    return this.request<HubStatusResponse>("GET", "/api/hub");
  }

  /**
   * 🛰️ 动态注册/切换 hub（agent 0.6.6+）
   * POST /api/hub —— agent 出站 WS 连接 hub 并等 ack（同步最长 15s），成功即入注册表
   * （KSTORE 启用时落盘 kstore data.hubregs，重启自动恢复）；
   * 500 unreachable 时注册项保留并持续退避重连，422/409 为永久错误不保留
   */
  async registerHub(data: HubRegisterRequest): Promise<HubRegisterResponse> {
    return this.request<HubRegisterResponse>("POST", "/api/hub", data);
  }

  /**
   * 🛰️ 注销 hub 注册（agent 0.6.6+）
   * DELETE /api/hub —— 停止对应中继隧道并移出注册表（kstore 同步删除）；未注册返回 404
   */
  async unregisterHub(kname: string): Promise<HubUnregisterResponse> {
    return this.request<HubUnregisterResponse>("DELETE", "/api/hub", { kname });
  }

  // ==================== 运行时端口白名单（agent 0.6.7+ 分组口径，py/js/java/java11） ====================

  /**
   * 📡 查询反代端口白名单快照（分组口径）
   * GET /api/proxy/config —— hub / local 两组各自 {env_ports, runtime_ports, effective_ports} + kstore_enabled
   */
  async getProxyWhitelist(): Promise<ProxyWhitelistConfig> {
    return this.request<ProxyWhitelistConfig>("GET", "/api/proxy/config");
  }

  /**
   * 📡 整体覆盖所选组的运行时可变白名单（agent 0.6.7+ 续批六）
   * POST /api/proxy/config body {"ports":[7788,9090],"scope":"local"|"hub"} —— scope 缺省 local（面板显式传）；
   * 幂等，非法/越界条目 agent 静默过滤；KSTORE 启用时落盘 data.proxyports 重启恢复（未启用 persisted=false 仅内存）；
   * ports 非数组 → 422 invalid_ports；scope 非法 → 422 invalid_scope。仅覆盖所选组可变部分（组 env 不受影响），即时生效
   */
  async setProxyWhitelist(ports: number[], scope: ProxyWhitelistScope = 'local'): Promise<ProxyWhitelistSetResponse> {
    return this.request<ProxyWhitelistSetResponse>("POST", "/api/proxy/config", { ports, scope });
  }

  /**
   * 📡 清空所选组运行时可变白名单，回落组 env（agent 0.6.7+ 续批六）
   * DELETE /api/proxy/config?scope=hub|local —— 组 env 部分仍生效；落盘同步清空。
   * 面板恒显式传 scope：无 scope 的 DELETE 会清空两组（HUB 组含注册并入端口），面板不使用该形态
   */
  async clearProxyWhitelist(scope: ProxyWhitelistScope): Promise<ProxyWhitelistClearResponse> {
    return this.request<ProxyWhitelistClearResponse>("DELETE", "/api/proxy/config", undefined, { scope });
  }
}
// ==================== 节点客户端工厂 ====================

/**
 * 节点实际连接域名：resolvedUrl（shz.al 动态解析出的隧道地址）非空时优先，
 * 否则回落 domain。domain 字段语义不变（用户配置的展示域名）。
 */
export function effectiveNodeDomain(node: Pick<AgentNode, 'domain' | 'resolvedUrl'>): string {
  return node.resolvedUrl?.trim() || node.domain;
}

/**
 * 状态页资产摘要（上报给监控站的非敏感字段集合）：
 * useNodes.autoPushToStatusPage 与 Setting.triggerStatusPageUpload 共用本助手，保证两处口径一致。
 * relayMode 为节点级路由策略，仅当节点不跟随全局（force 强制中转 / direct 强制直连）时下发；
 * 字段缺省 = auto（跟随全局中转设置），监控站结合 proxies 中转名单自行选路。
 */
export interface StatusPageNodeSummary {
  id: string;
  name: string;
  domain: string;
  relayMode?: Exclude<NodeRelayMode, 'auto'>;
}

/** 从节点剥离出状态页摘要：锁定 id/name/有效域名 + 不跟随全局时的显式中转策略 */
export function statusPageNodeSummary(
  node: Pick<AgentNode, 'id' | 'name' | 'domain' | 'resolvedUrl' | 'relayMode'>
): StatusPageNodeSummary {
  const summary: StatusPageNodeSummary = {
    id: node.id,
    name: node.name,
    domain: effectiveNodeDomain(node)
  };
  if (node.relayMode === 'force' || node.relayMode === 'direct') {
    summary.relayMode = node.relayMode;
  }
  return summary;
}

/**
 * 节点客户端工厂：收敛「节点级密钥优先、全局配置兜底 + new AgentClient」的重复样板
 * （原先在 useNodes / task-daemon / App / FileManager / Terminal / Terminal2 / UpdateModal 八处各写一份）
 * 🔮 零预备请求预热：节点在 BASEINFO_TRUST_TTL_MS 内成功同步过（lastConnected 新鲜）时，
 *    其 baseinfo（含 session_key/noise_key/版本/明文模式位，由 useNodes 同步实时落账）
 *    大概率依然有效 —— 直接种入实例，首个业务请求零预备直达；
 *    密钥已被节点轮换时由 safeFetch 惰性补握手自愈（代价仅为一次透明重试）。
 */
export function createClientForNode(
  node: Pick<AgentNode, 'domain' | 'resolvedUrl' | 'ecdsaPrivateKey' | 'eciesPrivateKey' | 'relayMode' | 'baseinfo' | 'lastConnected'>,
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string },
  opts: { timeout?: number; Encryption?: boolean; forceProxy?: string } = {}
): AgentClient {
  const client = new AgentClient({
    domain: effectiveNodeDomain(node),
    eciesPrivateKey: node.eciesPrivateKey || globalConfig?.eciesPrivateKey || '',
    ecdsaPrivateKey: node.ecdsaPrivateKey || globalConfig?.ecdsaPrivateKey || '',
    timeout: opts.timeout ?? 15_000,
    Encryption: opts.Encryption ?? true,
    forceProxy: opts.forceProxy,
    relayMode: node.relayMode,
  });
  // 🔮 零预备请求预热：仅当节点持有的 baseinfo 带 session_key（常规加密会话，此前的成功回包）
  //    且 lastConnected 在新鲜窗口内时种入 —— DEBUG（x-encrypted: false）与生产明文认证
  //    （x-encrypted: plain）节点的会话身份无法从裸 baseinfo 判定，必须交给真实响应的模式
  //    位嗅探，故不做预热（走网络握手，与旧语义一致）。
  if (
    node.lastConnected && node.baseinfo && node.baseinfo.session_key &&
    Date.now() - node.lastConnected <= BASEINFO_TRUST_TTL_MS
  ) {
    client.seedSession({ baseinfo: node.baseinfo, fetchedAt: node.lastConnected });
  }
  return client;
}
