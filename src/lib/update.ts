// src/lib/update.ts
import { AgentAPIError, type AgentClient, type UpgradeStatusResponse, type UpgradeTriggerResponse } from './agent-client';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from './b64';
import {
  uploadFileInChunks,
  parsePathAndFilename,
  type UploadProgressPayload
} from './upload-chunk';
import {
  AGENT_REPO,
  applyAccelerator,
  isSourceConfigInvalid,
  readAgentSourceConfig,
  resolveAccelerator,
  resolveSourceRef,
  buildPubkeyEnvEntries,
  extractPersistEnvEntries,
  buildJsEnvHeader,
  buildPyEnvHeader,
  type PersistEnvEntry
} from './agent-source';

// ==================== 配置与常量定义 ====================

// 💡 弱网/被墙环境下 raw.githubusercontent.com 可能长时间无响应：
//    全部远端源码拉取统一 30s 超时，避免 UI 永远停在"正在获取云端最新源码轨道..."
// （signal 不可跨请求复用——一次 abort 即永久失效——故每个 fetch 现场创建）
const SRC_FETCH_TIMEOUT_MS = 30_000;

// 🔁 保留原端点配置：注入块固定紧跟 shebang 落在文件最头部（部署注入器行为），读 16KB 足以覆盖全部注入行
const HEAD_EXTRACT_BYTES = 16 * 1024;

// ==================== 0.7.3+ 管理器在线切换（docs/API.MD 十五） ====================
// url 模式由 agent 自行下载升级包（服务端总超时 600s），单次 POST 需放宽请求超时，避免客户端 60s 提前中断。
const UPGRADE_TRIGGER_URL_TIMEOUT_MS = 660_000;
// 切换窗口内的状态轮询用短超时：进程交棒瞬间请求会失败/挂起，短超时保证及时重试。
const UPGRADE_STATUS_TIMEOUT_MS = 10_000;
// 管理器就绪超时 120s + 切换后健康门控 30s + 余量
const UPGRADE_POLL_TIMEOUT_MS = 180_000;
const UPGRADE_POLL_INTERVAL_MS = 1_500;
const UPGRADE_VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
const VERSION_LIKE_REF_RE = /^v?\d+(?:\.\d+){1,2}(?:-[A-Za-z0-9._-]+)?$/i;

/**
 * 读取远端原主文件头部并提取历史部署注入的 KMODE/KSTORE 环境变量条目。
 * 供热升级弹窗预览/编辑（展示解析结果）与执行器自动兜底共用；失败直接抛错，由调用方决定提示与兜底。
 * 双通道：① downloadFile 裸流（dlEnc:false——x-dl-enc 不在 0.5.7→最新 agent 的 CORS 白名单，带它预检必挂）；
 * ② 失败回退 catFile JSON 通道——0.7.0-python 存在 h11 短流 bug（热升级覆盖写入原地截断文件，
 * FileResponse 声明的 Content-Length 交付不足 → IncompleteRead；经中转呈 Cloudflare 520、浏览器呈
 * Failed to fetch，0.7.1 已修），大文件/截断场景 cat 更稳；cat 上限 1MiB ≥ 16KB 提取窗口，足够。
 */
export async function readRemotePersistEntries(client: AgentClient, primaryFile: string, signal?: AbortSignal): Promise<PersistEnvEntry[]> {
  let head: string;
  try {
    const { blob } = await client.downloadFile(primaryFile, { dlEnc: false, signal });
    head = await blob.slice(0, HEAD_EXTRACT_BYTES).text();
  } catch (dlErr) {
    // 回退限制：主文件大于 1MiB 时 cat 会 413/报错——此时下载通道若失败则如实上抛原始错误
    const cat = await client.catFile(primaryFile).catch(() => { throw dlErr; });
    if (cat.status !== 'ok' || !cat.content) throw dlErr;
    head = cat.content.slice(0, HEAD_EXTRACT_BYTES);
  }
  return extractPersistEnvEntries(head);
}

/**
 * 执行器自动兜底路径：读取失败不阻断升级（原文件可能已不存在即全新部署，或链路瞬时异常），
 * 按无配置处理并走状态行提示。面板显式传入 persistEntries 时不经过本函数。
 */
async function readPrevPersistEntries(
  client: AgentClient,
  primaryFile: string,
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<PersistEnvEntry[]> {
  try {
    onStatusChange?.('正在读取原主文件头，提取节点现有 KMODE/KSTORE 配置...');
    const entries = await readRemotePersistEntries(client, primaryFile);
    onStatusChange?.(entries.length
      ? `已提取原节点配置 ${entries.length} 项（${entries.map(e => e.key).join(' / ')}），将原样写入新版本文件头`
      : '原文件头未发现 KMODE/KSTORE 注入（环境变量型部署或未启用），无需保留');
    return entries;
  } catch {
    onStatusChange?.('⚠️ 原主文件读取失败，跳过配置保留（若该节点为文件头注入型部署，升级后需重新配置 KMODE/KSTORE）');
    return [];
  }
}

export type AgentType = 'nodejs' | 'python' | 'go' | 'java' | 'unknown';

/** 兼容别名：上传进度负载统一由 upload-chunk 引擎定义 */
export type UpdateProgressPayload = UploadProgressPayload;

// ==================== 管理器升级辅助 ====================

interface PreparedSecondaryFile {
  targetPath: string;
  blob: Blob;
  progressLabel: string;
}

interface PreparedUpgradePayload {
  blob: Blob;
  /** 实际上传字节（Node/Python 为已注入文件头后的内容）的 SHA-256，staging 路径模式使用 */
  sha256: string;
  /** 原始下载字节的 SHA-256（agent 先验原始字节、再注入文件头），url 模式使用 */
  rawSha256: string;
  /** url 模式交给 agent 自行下载的地址 */
  url: string;
  /** Node/Python：url 模式下由 agent 写入文件头的环境变量（公钥 + 弹窗编辑后的变量） */
  env?: Record<string, string>;
  secondary?: PreparedSecondaryFile;
  primaryProgressLabel: string;
}

/** staging 路径模式不可用（上传被 FILE_ROOT 拦截 / POST 返回 invalid_path），调用方可回退 url 模式 */
class StagingUnavailableError extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super(errorMessage(original));
    this.name = 'StagingUnavailableError';
    this.original = original;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256HexOfBytes(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function getAgentErrorCode(err: unknown): string | undefined {
  const raw = (err as { data?: unknown } | null)?.data;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return undefined; }
  }
  if (parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string') {
    return (parsed as { code: string }).code;
  }
  return undefined;
}

function isVersionLikeRef(ref: string): boolean {
  return VERSION_LIKE_REF_RE.test(ref.trim());
}

/** 目标轨道 ref → POST /api/upgrade 的 version 标识：去前导 v，清洗非法字符，限长 32 */
function buildUpgradeVersionLabel(sourceRef: string): string {
  const trimmed = sourceRef.trim();
  const normalized = /^v\d/i.test(trimmed) ? trimmed.replace(/^v/i, '') : trimmed;
  if (UPGRADE_VERSION_RE.test(normalized)) return normalized;
  const cleaned = normalized.replace(/[^0-9A-Za-z._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return cleaned || 'custom';
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 探测 0.7.3+ 升级路由：旧版无路由（404）返回 null；其它错误直接上抛，避免误入覆盖流程 */
async function probeUpgradeStatus(client: AgentClient): Promise<UpgradeStatusResponse | null> {
  try {
    const status = await client.getUpgradeStatus();
    if (!status || typeof status !== 'object') return null;
    if (status.mode !== 'managed' && status.mode !== 'alone') return null;
    return status;
  } catch (err) {
    if (err instanceof AgentAPIError && err.statusCode === 404) return null;
    if ((err as { statusCode?: unknown } | null)?.statusCode === 404) return null;
    throw err;
  }
}

async function buildUpgradePayload(args: {
  agentType: string;
  resolve: (sub: string) => string;
  pubkeyEntries: PersistEnvEntry[];
  persistEntries: PersistEnvEntry[];
  options: { primaryFile: string; secondaryFile?: string };
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void;
}): Promise<PreparedUpgradePayload> {
  const { agentType, resolve, pubkeyEntries, persistEntries, options, onStatusChange } = args;

  const buildEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const entry of [...pubkeyEntries, ...persistEntries]) env[entry.key] = entry.value;
    return env;
  };
  const resolveSecondaryTarget = (): string | undefined => {
    if (!options.secondaryFile) return undefined;
    const { path } = parsePathAndFilename(options.primaryFile);
    return `${path}${options.secondaryFile}`;
  };

  switch (agentType) {
    case 'nodejs': {
      onStatusChange?.('Node.js 轨道：正在编译打包并准备推送至远端目标位置...');
      const jsUrl = resolve('/js/agent_obs.js');
      const pkgUrl = resolve('/js/package.json');
      const [jsRes, pkgRes] = await Promise.all([
        fetch(jsUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) }),
        fetch(pkgUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) }),
      ]);
      if (!jsRes.ok || !pkgRes.ok) throw new Error('拉取远程 Node.js 源码失败');

      const rawJsBytes = new Uint8Array(await jsRes.arrayBuffer());
      const pkgContent = await pkgRes.text();
      const jsContent = new TextDecoder().decode(rawJsBytes);
      // 🔑 公钥与 KMODE/KSTORE 统一走文件头环境变量注入（与下载定制包同一实现）
      const jsInjected = buildJsEnvHeader([...pubkeyEntries, ...persistEntries], jsContent);
      const payloadBytes = new TextEncoder().encode(jsInjected || jsContent);
      const secondaryTarget = resolveSecondaryTarget();
      return {
        blob: new Blob([payloadBytes], { type: 'text/javascript' }),
        sha256: sha256HexOfBytes(payloadBytes),
        rawSha256: sha256HexOfBytes(rawJsBytes),
        url: jsUrl,
        env: buildEnv(),
        secondary: secondaryTarget
          ? {
              targetPath: secondaryTarget,
              blob: new Blob([pkgContent], { type: 'application/json' }),
              progressLabel: 'package.json 灌录中',
            }
          : undefined,
        primaryProgressLabel: 'index.js 灌录中',
      };
    }

    case 'python': {
      onStatusChange?.('Python 轨道：正在从云端调取并转译主环境特征...');
      const pyUrl = resolve('/py/agent_obs.py');
      const reqUrl = resolve('/py/requirements.txt');
      const [pyRes, reqRes] = await Promise.all([
        fetch(pyUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) }),
        fetch(reqUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) }),
      ]);
      if (!pyRes.ok || !reqRes.ok) throw new Error('拉取远程 Python 源码失败');

      const rawPyBytes = new Uint8Array(await pyRes.arrayBuffer());
      const reqContent = await reqRes.text();
      const pyContent = new TextDecoder().decode(rawPyBytes);
      // 🔑 同 Node.js：公钥与 KMODE/KSTORE 经文件头 os.environ 注入（下载定制包同一实现）
      const pyInjected = buildPyEnvHeader([...pubkeyEntries, ...persistEntries], pyContent);
      const payloadBytes = new TextEncoder().encode(pyInjected || pyContent);
      const secondaryTarget = resolveSecondaryTarget();
      return {
        blob: new Blob([payloadBytes], { type: 'text/x-python' }),
        sha256: sha256HexOfBytes(payloadBytes),
        rawSha256: sha256HexOfBytes(rawPyBytes),
        url: pyUrl,
        env: buildEnv(),
        secondary: secondaryTarget
          ? {
              targetPath: secondaryTarget,
              blob: new Blob([reqContent], { type: 'text/plain' }),
              progressLabel: 'requirements.txt 灌录中',
            }
          : undefined,
        primaryProgressLabel: '主脚本灌录中',
      };
    }

    case 'go': {
      onStatusChange?.('Go 静态编译轨道：正在拉取全新的预编译核心二进制流...');
      const goUrl = resolve('/go/agent');
      const goRes = await fetch(goUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!goRes.ok) throw new Error('拉取远程 Go 核心可执行程序失败');

      const rawBytes = new Uint8Array(await goRes.arrayBuffer());
      const hash = sha256HexOfBytes(rawBytes);
      return {
        blob: new Blob([rawBytes]),
        sha256: hash,
        rawSha256: hash,
        url: goUrl,
        primaryProgressLabel: 'Go二进制核心分块上传中',
      };
    }

    case 'java': {
      onStatusChange?.('Java 字节码轨道：正在调取混淆重构版 server.jar...');
      const javaUrl = resolve('/java/target/kisama-agent-java-0.1.0-obfuscated.jar');
      const javaRes = await fetch(javaUrl, { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!javaRes.ok) throw new Error('拉取远程 Java 核心 Jar 包失败');

      const rawBytes = new Uint8Array(await javaRes.arrayBuffer());
      const hash = sha256HexOfBytes(rawBytes);
      return {
        blob: new Blob([rawBytes]),
        sha256: hash,
        rawSha256: hash,
        url: javaUrl,
        primaryProgressLabel: 'Java核心Jar包分块上传中',
      };
    }

    default:
      throw new Error(`不支持的代理类型：${agentType}`);
  }
}

async function uploadSecondaryFile(
  client: AgentClient,
  secondary: PreparedSecondaryFile | undefined,
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<void> {
  if (!secondary) return;
  onStatusChange?.(`正在热重写环境依赖配置：${secondary.targetPath}`);
  await uploadFileInChunks(client, secondary.targetPath, secondary.blob, (p) => onStatusChange?.(secondary.progressLabel, p));
}

/** 旧版 / --alone 节点：保持原有覆盖主文件流程（依赖外部守护进程重启生效） */
async function executeLegacyUpdate(
  client: AgentClient,
  payload: PreparedUpgradePayload,
  options: { primaryFile: string },
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<void> {
  onStatusChange?.(`正在热重写远端主实体：${options.primaryFile}`);
  await uploadFileInChunks(client, options.primaryFile, payload.blob, (p) => onStatusChange?.(payload.primaryProgressLabel, p));
  await uploadSecondaryFile(client, payload.secondary, onStatusChange);
}

/** 轮询 GET /api/upgrade，等管理器落位、健康门控结束并给出本次切换的最终结果 */
async function waitForManagedSwitchResult(
  client: AgentClient,
  baseline: { pid: number | null; lastJson: string },
  info: { from: string; to: string },
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<void> {
  const startedAt = Date.now();
  let lastError = '';
  let announcedOnline = false;

  while (Date.now() - startedAt < UPGRADE_POLL_TIMEOUT_MS) {
    await sleep(UPGRADE_POLL_INTERVAL_MS);
    let st: UpgradeStatusResponse;
    try {
      st = await client.getUpgradeStatus({ timeoutMs: UPGRADE_STATUS_TIMEOUT_MS });
    } catch (err) {
      // 切换窗口/重启瞬间连接中断属预期，保留最后错误用于超时提示
      lastError = errorMessage(err);
      continue;
    }
    if (!st || typeof st !== 'object') continue;

    if (st.pid !== null && baseline.pid !== null && st.pid !== baseline.pid && !announcedOnline) {
      announcedOnline = true;
      onStatusChange?.(`新版本进程已上线（pid ${st.pid}），等待管理器 30 秒健康门控...`);
    }
    if (st.pending) continue;

    const lastJson = JSON.stringify(st.last ?? null);
    if (!st.last || lastJson === baseline.lastJson) continue;
    // 不是本次切换的结果记录（例如历史残留）——继续等待
    if (st.last.to && st.last.to !== info.to && st.last.to !== info.from) continue;

    if (st.last.result === 'ok') {
      onStatusChange?.(`✅ 管理器健康门控通过，已切换到 ${st.last.to || info.to}`);
      return;
    }
    const reason = st.last.reason ? `：${st.last.reason}` : '';
    const from = st.last.from || info.from;
    const to = st.last.to || info.to;
    if (st.last.result === 'rolled_back') {
      throw new Error(`管理器已回滚到旧版本（${from}），切换到 ${to} 失败${reason}`);
    }
    throw new Error(`管理器切换 ${to} 失败${reason}`);
  }

  const detail = lastError ? `（最后错误：${lastError}）` : '';
  throw new Error(`等待管理器切换结果超时（${Math.round(UPGRADE_POLL_TIMEOUT_MS / 1000)}s），请检查节点状态或稍后在 GET /api/upgrade 查看结果${detail}`);
}

/** 0.7.3+ 管理器模式：POST /api/upgrade 触发切换 → 管理器落位 + 30s 健康门控 + 失败回滚 → 轮询结果 */
async function executeManagedUpdate(
  client: AgentClient,
  status: UpgradeStatusResponse,
  payload: PreparedUpgradePayload,
  agentType: string,
  sourceRef: string,
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<void> {
  const version = buildUpgradeVersionLabel(sourceRef);
  const allowDowngrade = !isVersionLikeRef(sourceRef);
  const baseline = { pid: status.pid, lastJson: JSON.stringify(status.last ?? null) };
  onStatusChange?.(`节点为 0.7.3+ 管理器模式，将通过 /api/upgrade 在线切换到 ${version}`);

  // 依赖清单不在 /api/upgrade 的载荷范围内，仍用既有上传接口同步（与旧流程一致，触发切换前完成）
  await uploadSecondaryFile(client, payload.secondary, onStatusChange);

  const triggerViaPath = async (): Promise<UpgradeTriggerResponse> => {
    if (!status.staging) throw new StagingUnavailableError(new Error('节点未返回 staging 暂存路径'));
    onStatusChange?.(`正在上传新版本到管理器暂存区：${status.staging}`);
    try {
      await uploadFileInChunks(client, status.staging, payload.blob, (p) => onStatusChange?.('升级包暂存中', p));
    } catch (err) {
      throw new StagingUnavailableError(err);
    }
    onStatusChange?.(`正在请求管理器切换到 ${version}...`);
    try {
      return await client.triggerUpgrade({
        version,
        sha256: payload.sha256,
        path: status.staging,
        allow_downgrade: allowDowngrade || undefined,
      });
    } catch (err) {
      if (getAgentErrorCode(err) === 'invalid_path') throw new StagingUnavailableError(err);
      throw err;
    }
  };

  const triggerViaUrl = async (): Promise<UpgradeTriggerResponse> => {
    onStatusChange?.('正在请求节点自行下载新版本（url 模式）...');
    return client.triggerUpgrade({
      version,
      sha256: payload.rawSha256,
      url: payload.url,
      env: payload.env,
      allow_downgrade: allowDowngrade || undefined,
    }, { timeoutMs: UPGRADE_TRIGGER_URL_TIMEOUT_MS });
  };

  let trigger: UpgradeTriggerResponse;
  if (agentType === 'go') {
    // go 端 /api/fileraw 恒按相对 FILE_ROOT 解释路径，无法从面板可靠构造 staging 相对路径 → 仅 url 模式
    trigger = await triggerViaUrl();
  } else if (agentType === 'java') {
    // Java/Java11：jar 体积大，优先让 agent 自行下载；下载失败再尝试暂存路径上传
    try {
      trigger = await triggerViaUrl();
    } catch (urlErr) {
      if (getAgentErrorCode(urlErr) !== 'download_failed') throw urlErr;
      const urlMsg = errorMessage(urlErr);
      onStatusChange?.(`url 模式下载失败（${urlMsg}），尝试暂存路径模式...`);
      try {
        trigger = await triggerViaPath();
      } catch (pathErr) {
        throw new Error(`管理器在线升级失败（url 模式：${urlMsg}；staging 模式：${errorMessage(pathErr)}）`);
      }
    }
  } else {
    // Node/Python：优先 staging 路径模式，保留弹窗对文件头变量的精确编辑（删除/清空可生效）
    try {
      trigger = await triggerViaPath();
    } catch (pathErr) {
      if (!(pathErr instanceof StagingUnavailableError)) throw pathErr;
      const pathMsg = errorMessage(pathErr.original);
      onStatusChange?.(`暂存路径模式不可用（${pathMsg}），回退 url 模式（由节点自行下载）...`);
      try {
        trigger = await triggerViaUrl();
      } catch (urlErr) {
        throw new Error(`管理器在线升级失败（staging 模式：${pathMsg}；url 模式：${errorMessage(urlErr)}）`);
      }
    }
  }

  if (trigger.result === 'already_current') {
    onStatusChange?.(`目标版本 ${trigger.version || version} 与当前运行版本一致，无需切换`);
    return;
  }
  if (trigger.result !== 'switching') {
    throw new Error(`管理器返回了未识别的升级结果：${String((trigger as { result?: unknown }).result)}`);
  }
  const expectedTo = trigger.to || version;
  onStatusChange?.(`管理器已受理切换（${trigger.from || status.version} → ${expectedTo}），等待进程交棒...`);
  await waitForManagedSwitchResult(
    client,
    baseline,
    { from: trigger.from || status.version, to: expectedTo },
    onStatusChange
  );
}

// ==================== 🚀 外部可直接调用公共业务核心接口 ====================

/**
 * 分布式自适应参数注入型核心热升级执行器 (裸流直传版)
 * 0.7.3+ 管理器模式节点走 GET/POST /api/upgrade 真正切换新版本（健康门控/失败回滚）；
 * 旧版或 --alone 单进程节点回退为覆盖主文件（需外部守护进程重启）。
 */
export async function executeAgentUpdate(
  client: AgentClient,
  globalConfig: { ecdsaPublicKey?: string; eciesPublicKey?: string; ecdsaPrivateKey?: string; eciesPrivateKey?: string },
  options: { agentType: string; primaryFile: string; secondaryFile?: string; persistEntries?: PersistEnvEntry[] },
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<boolean> {
  
  const ecdsaPublicKey = globalConfig.ecdsaPublicKey || globalConfig.ecdsaPrivateKey || '';
  const eciesPublicKey = globalConfig.eciesPublicKey || globalConfig.eciesPrivateKey || '';

  if (!ecdsaPublicKey || !eciesPublicKey) {
    throw new Error('更新中止：控制端全局公钥上下文为空，无法完成特征动态编译织入');
  }

  // 📥 版本渠道与加速节点跟随 AgentDownload 下载设置（localStorage: kisama_agent_source_config）
  const sourceCfg = readAgentSourceConfig();
  if (isSourceConfigInvalid(sourceCfg)) {
    throw new Error('更新中止：下载源配置未完成（自选渠道/自定义加速前缀为空），请在 Agent 下载设置中补全');
  }
  onStatusChange?.('正在获取云端源码轨道...');
  const sourceRef = await resolveSourceRef(sourceCfg);
  const accelerator = resolveAccelerator(sourceCfg);
  const rawBase = `https://raw.githubusercontent.com/${AGENT_REPO}/${sourceRef}`;
  const resolve = (sub: string) => applyAccelerator(`${rawBase}${sub}`, accelerator);
  const sourceLabel = accelerator ? `${sourceRef}（经 ${accelerator.label}）` : sourceRef;
  onStatusChange?.(`源码轨道：${sourceLabel}`);

  const agentType = options.agentType;
  // 🔁 原端点配置保留（仅 Node/Python 文件头注入轨道）：优先用热升级面板编辑后的变量集
  //    （面板未传——旧调用方或弹窗读取失败——时回退自动提取远端原文件头）
  const headerInjectTrack = agentType === 'nodejs' || agentType === 'python';
  // 🔑 ECDSA 注入值统一归一为 33 字节压缩点 Base64 短格式（与方式二/三/四、Go/Java .env 一致），
  //    无法归一（如误把私钥当公钥）时中止——不能升级出一个缺公钥、起不来的 agent。
  //    ⚠️ 动态加载 generate_key：@noble/curves 不应打进首屏，仅热升级时按需拉取
  let pubkeyEntries: PersistEnvEntry[] = [];
  if (headerInjectTrack) {
    const { ecdsaToShortPubkeyB64 } = await import('./generate_key');
    const ecdsaShort = ecdsaToShortPubkeyB64(ecdsaPublicKey);
    if (!ecdsaShort) {
      throw new Error('更新中止：ECDSA 公钥无法解析为 33 字节压缩 Base64 短格式，请先在设置中重新生成或填写公钥');
    }
    pubkeyEntries = buildPubkeyEnvEntries(ecdsaShort, eciesPublicKey);
  }
  const persistEntries = !headerInjectTrack
    ? []
    : options.persistEntries !== undefined
      ? options.persistEntries
      : await readPrevPersistEntries(client, options.primaryFile, onStatusChange);
  if (headerInjectTrack && options.persistEntries !== undefined) {
    onStatusChange?.(persistEntries.length
      ? `公钥与 ${persistEntries.length} 项环境变量将写入文件头（${persistEntries.map(e => e.key).join(' / ')}）`
      : '公钥将写入文件头；升级面板未保留 KMODE/KSTORE 变量');
  }

  const payload = await buildUpgradePayload({
    agentType,
    resolve,
    pubkeyEntries,
    persistEntries,
    options,
    onStatusChange,
  });

  const upgradeStatus = await probeUpgradeStatus(client);
  if (upgradeStatus?.mode === 'managed') {
    await executeManagedUpdate(client, upgradeStatus, payload, agentType, sourceRef, onStatusChange);
  } else {
    if (upgradeStatus?.mode === 'alone') {
      onStatusChange?.('节点为 --alone 单进程模式，不支持在线切换；回退为覆盖文件（需外部守护进程重启生效）');
    }
    await executeLegacyUpdate(client, payload, options, onStatusChange);
  }

  onStatusChange?.('🎉 远端目标资产热更新对齐全线大捷！');
  return true;
}
