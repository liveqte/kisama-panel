// src/lib/update.ts
import { AgentClient } from './agent-client';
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

// ==================== 🚀 外部可直接调用公共业务核心接口 ====================

/**
 * 分布式自适应参数注入型核心热升级执行器 (裸流直传版)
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
  switch (agentType) {
    case 'nodejs': {
      onStatusChange?.(`Node.js 轨道：正在编译打包并准备推送至远端目标位置...`);
      const jsRes = await fetch(resolve('/js/agent_obs.js'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      const pkgRes = await fetch(resolve('/js/package.json'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!jsRes.ok || !pkgRes.ok) throw new Error('拉取远程 Node.js 源码失败');

      let jsContent = await jsRes.text();
      const pkgContent = await pkgRes.text();

      // 🔑 公钥与 KMODE/KSTORE 统一走文件头环境变量注入（与下载定制包同一实现）：
      //    混淆只改标识符/字符串形态，文件头位置恒定，无需匹配源码占位符
      const jsInjected = buildJsEnvHeader([
        ...pubkeyEntries,
        ...persistEntries
      ], jsContent);
      if (jsInjected) jsContent = jsInjected;

      const jsBlob = new Blob([jsContent], { type: 'text/javascript' });
      const pkgBlob = new Blob([pkgContent], { type: 'application/json' });

      onStatusChange?.(`正在热重写远端主实体：${options.primaryFile}`);
      await uploadFileInChunks(client, options.primaryFile, jsBlob, (p) => onStatusChange?.('index.js 灌录中', p));
      
      if (options.secondaryFile) {
        const { path } = parsePathAndFilename(options.primaryFile);
        const targetPkgPath = `${path}${options.secondaryFile}`;
        onStatusChange?.(`正在热重写环境依赖配置：${targetPkgPath}`);
        await uploadFileInChunks(client, targetPkgPath, pkgBlob, (p) => onStatusChange?.('package.json 灌录中', p));
      }
      break;
    }

    case 'python': {
      onStatusChange?.('Python 轨道：正在从云端调取并转译主环境特征...');
      const pyRes = await fetch(resolve('/py/agent_obs.py'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      const reqRes = await fetch(resolve('/py/requirements.txt'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!pyRes.ok || !reqRes.ok) throw new Error('拉取远程 Python 源码失败');

      let pyContent = await pyRes.text();
      const reqContent = await reqRes.text();

      // 🔑 同 Node.js：公钥与 KMODE/KSTORE 经文件头 os.environ 注入（下载定制包同一实现）
      const pyInjected = buildPyEnvHeader([
        ...pubkeyEntries,
        ...persistEntries
      ], pyContent);
      if (pyInjected) pyContent = pyInjected;

      const pyBlob = new Blob([pyContent], { type: 'text/x-python' });
      const reqBlob = new Blob([reqContent], { type: 'text/plain' });

      onStatusChange?.(`正在热重写远端主脚本：${options.primaryFile}`);
      await uploadFileInChunks(client, options.primaryFile, pyBlob, (p) => onStatusChange?.('主脚本灌录中', p));
      
      if (options.secondaryFile) {
        const { path } = parsePathAndFilename(options.primaryFile);
        const targetReqPath = `${path}${options.secondaryFile}`;
        onStatusChange?.(`正在热重写依赖配置：${targetReqPath}`);
        await uploadFileInChunks(client, targetReqPath, reqBlob, (p) => onStatusChange?.('requirements.txt 灌录中', p));
      }
      break;
    }

    case 'go': {
      onStatusChange?.('Go 静态编译轨道：正在拉取全新的预编译核心二进制流...');
      const goRes = await fetch(resolve('/go/agent'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!goRes.ok) throw new Error('拉取远程 Go 核心可执行程序失败');

      const goBlob = await goRes.blob();
      onStatusChange?.(`正在向远端流式覆盖编译包：${options.primaryFile}`);
      await uploadFileInChunks(client, options.primaryFile, goBlob, (p) => onStatusChange?.('Go二进制核心分块上传中', p));
      break;
    }

    case 'java': {
      onStatusChange?.('Java 字节码轨道：正在调取混淆重构版 server.jar...');
      const javaRes = await fetch(resolve('/java/target/kisama-agent-java-0.1.0-obfuscated.jar'), { signal: AbortSignal.timeout(SRC_FETCH_TIMEOUT_MS) });
      if (!javaRes.ok) throw new Error('拉取远程 Java 核心 Jar 包失败');

      const javaBlob = await javaRes.blob();
      onStatusChange?.(`正在向远端流式覆盖组件包：${options.primaryFile}`);
      await uploadFileInChunks(client, options.primaryFile, javaBlob, (p) => onStatusChange?.('Java核心Jar包分块上传中', p));
      break;
    }
  }

  onStatusChange?.('🎉 远端目标资产热更新对齐全线大捷！');
  return true;
}