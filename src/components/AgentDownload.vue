<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue';
import { zipSync, strToU8 } from 'fflate';
import { useToast } from '../composables/useToast';
import {
  AGENT_REPO,
  fetchReleaseList,
  applyAccelerator,
  GH_ACCELERATORS,
  SOURCE_STORAGE_KEY,
  readAgentSourceConfig,
  resolveAccelerator,
  resolveGhMirrorPrefix,
  buildPubkeyEnvEntries,
  buildJsEnvHeader,
  buildPyEnvHeader,
  isValidKstoreKey,
  type AgentReleaseChannel,
  type AgentReleaseInfo
} from '../lib/agent-source';
import { scheduleConfigSync } from '../lib/config-sync-scheduler';
import { isShzHubAlias, normalizeHubIdentity } from '../lib/shz-resolver';
import { ecdsaToShortPubkeyB64 } from '../lib/generate_key';

// ============ 配置区域 ============
// 版本渠道 + GitHub 加速前缀（均可持久化，见 localStorage: kisama_agent_source_config）
const FALLBACK_TAG = '0.7.0';

const versionChannel = ref<AgentReleaseChannel>('latest');
const customRef = ref('');            // 渠道=custom 时的 tag 或分支名
const releases = ref<AgentReleaseInfo[]>([]);
const releasesLoading = ref(false);
const releasesFailed = ref(false);

const useCdn = ref(false);
const cdnNodeId = ref<string>(GH_ACCELERATORS[0].id);
const cdnCustomBase = ref('');

/** 实际生效的加速节点；未启用或自定义前缀为空 → null（直连） */
const activeAccelerator = computed(() => {
  if (!useCdn.value) return null;
  const found = GH_ACCELERATORS.find(a => a.id === cdnNodeId.value);
  if (!found) return null;
  const base = found.id === 'custom' ? cdnCustomBase.value.trim() : found.base;
  return base ? { ...found, base } : null;
});

const activeTag = computed(() => {
  if (versionChannel.value === 'custom') return customRef.value.trim();
  if (versionChannel.value === 'prerelease') return releases.value[0]?.tag ?? '';
  return releases.value.find(r => !r.prerelease)?.tag ?? '';
});
/** raw 地址使用的 ref；custom 渠道可填分支名，其余渠道一律 tag 短名 */
const versionRef = computed(() => activeTag.value || FALLBACK_TAG);
/** 未取到 releases 且用户尚未手填时，界面提示正在使用兜底版本 */
const usingFallbackTag = computed(() => !activeTag.value);
// 自选渠道留空 / 自定义加速前缀留空：都属于配置未完成，禁止据此打包下载
const sourceInvalid = computed(() =>
  (versionChannel.value === 'custom' && !customRef.value.trim())
  || (useCdn.value && cdnNodeId.value === 'custom' && !cdnCustomBase.value.trim())
);

const REMOTE_PATHS = computed(() => {
  const rawBase = `https://raw.githubusercontent.com/${AGENT_REPO}/${versionRef.value}`;
  const acc = activeAccelerator.value;
  const resolve = (sub: string) => applyAccelerator(`${rawBase}${sub}`, acc);
  return {
    pyScript: resolve('/py/agent_obs.py'),
    requirements: resolve('/py/requirements.txt'),
    jsScript: resolve('/js/agent_obs.js'),
    packageJson: resolve('/js/package.json'),
    goBinary: resolve('/go/agent'), // 动态拼接 Go 二进制地址（Linux amd64）
    goWinBinary: resolve('/go/agent-windows-amd64.exe'), // Go Windows x64 二进制（同 ref、同加速）
    goServiceScript: resolve('/go/kisama_service.sh'), // Go 服务管理脚本（与 agent 本体同 ref、同加速）
    goServiceScriptWin: resolve('/go/kisama_service.ps1'), // Go Windows 服务脚本（PowerShell，同 ref、同加速）
    javaJar: resolve('/java/target/kisama-agent-java-0.1.0-obfuscated.jar'), // Java 17 混淆包
    java11Jar: resolve('/java11/target/kisama-agent-java-0.1.0-obfuscated.jar') // Java 11 混淆包
  };
});

async function loadReleases() {
  releasesLoading.value = true;
  try {
    releases.value = await fetchReleaseList(AGENT_REPO);
    releasesFailed.value = false;
  } catch (e) {
    console.error('获取 Agent 版本列表失败', e);
    releasesFailed.value = true;
  } finally {
    releasesLoading.value = false;
  }
}

function restoreSourceConfig() {
  const cfg = readAgentSourceConfig();
  versionChannel.value = cfg.versionChannel;
  customRef.value = cfg.customRef;
  useCdn.value = cfg.useCdn;
  cdnNodeId.value = cfg.cdnNodeId;
  cdnCustomBase.value = cfg.cdnCustomBase;
}

watch([versionChannel, customRef, useCdn, cdnNodeId, cdnCustomBase], () => {
  localStorage.setItem(SOURCE_STORAGE_KEY, JSON.stringify({
    versionChannel: versionChannel.value,
    customRef: customRef.value,
    useCdn: useCdn.value,
    cdnNodeId: cdnNodeId.value,
    cdnCustomBase: cdnCustomBase.value
  }));
});

onMounted(() => {
  restoreKmodeConfig();
  restoreKstoreConfig();
  restoreSourceConfig();
  loadReleases();
});

// ============ KMODE 隧道启动模式（agent 0.4.8+，Go 版不支持） ============
const KMODE_STORAGE_KEY = 'kisama_kmode_config';

const kmode = ref('0');   // '0' 关闭；'1' 隧道+域名文件+stdin；'2' 隧道+shz.al 静默上报；'3' kisama-hub 公网中继
// 标题前复选框视图模型：取消勾选 = 关闭（kmode='0'，不注入）；重新勾选恢复上次所选模式（默认模式1）。
// 持久化契约保持不变（仍写 kisama_kmode_config.kmode，'0' 即关闭），旧配置与云同步双向兼容。
const lastKmode = ref<'1' | '2' | '3'>('1');
const kmodeEnabled = computed({
  get: () => kmode.value !== '0',
  set: (v: boolean) => {
    if (v) {
      kmode.value = lastKmode.value;
    } else if (kmode.value !== '0') {
      lastKmode.value = kmode.value as '1' | '2' | '3';
      kmode.value = '0';
    }
  }
});
const kpath = ref('');    // 模式1 域名文件路径，留空 = agent 默认 $HOME/domain.txt
const kname = ref('');    // 模式2 shz.al 自定义名 / 模式3 hub 注册名（同注入键 KNAME，校验规则按模式分派）
const knameKey = ref(''); // 模式2 管理密钥，留空 = agent 复用 KNAME
// ⚡ 启动隧道走 QUIC 边缘传输（agent 0.6.2+，KMODE 值 1q/2q/1quic/2quic 等价，取短形）；
//    模式1（0.7.1 起 agent 四端 1q 均可用）与模式2 均可勾选，仅影响 agent ↔ Cloudflare edge
//    的传输协议，域名文件 / shz.al 交付语义不变，建连失败自动回退 h2
const kmodeQuic = ref(false);
// 🛰️ 模式3（agent 0.6.6+，py/js/java）：自建 kisama-hub 公网中继——agent 出站 WS 长连 hub，
//    hub 借公网线路开放 /{KNAME}/api/* 中继；不依赖 trycloudflare
const khub = ref('');      // 模式3 hub 基址（http/https）
const khubPorts = ref(''); // 模式3 端口反代白名单（选填，逗号分隔），留空 = 禁用端口反代
// 🗂️ 模式3 节点分组（agent 0.6.10+，KHUB_GROUP）：注册帧 group 字段的唯一权威来源，
//    仅订阅视图组织、不是访问控制；TrimSpace+小写归一后限 ^[a-z0-9][a-z0-9-]{0,62}$，空=根组
const khubGroup = ref('');

// KNAME 规则按模式分派（agent 端不合法会静默退化/拒绝，必须前置拦截）：
// 模式2 shz.al：≥3 字符，限字母数字及 +_-[]*$=@,;/；
// 模式3 hub：^[a-z0-9][a-z0-9-]{1,62}$ 且不得为 hub 保留名（api/agents/health/tunnel/static/sub/favicon.ico）
const KNAME_PATTERN = /^[A-Za-z0-9+\-_\[\]*$=@,;/]{3,}$/;
const HUB_KNAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const HUB_KNAME_RESERVED = new Set(['api', 'agents', 'health', 'tunnel', 'static', 'sub', 'favicon.ico']);
const knameValid = computed(() => {
  const k = kname.value.trim();
  if (kmode.value === '2') return KNAME_PATTERN.test(k);
  if (kmode.value === '3') return HUB_KNAME_PATTERN.test(k) && !HUB_KNAME_RESERVED.has(k);
  return true;
});

// 模式3 hub 地址与端口白名单校验（与 agent 端 POST /api/hub 校验同口径，前置拦截）
const khubValid = computed(() => kmode.value !== '3' || /^https?:\/\/.+/i.test(khub.value.trim()));
const khubPortsValid = computed(() => {
  if (kmode.value !== '3') return true;
  const raw = khubPorts.value.trim();
  if (!raw) return true;
  const parts = raw.split(/[,，\s]+/).filter(Boolean);
  return parts.length > 0 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 65535);
});
// 模式3 节点分组校验：对齐 agent 端 TrimSpace+小写归一后的正则（空 = 根组，合法）
const HUB_GROUP_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const normalizedHubGroup = computed(() => khubGroup.value.trim().toLowerCase());
const khubGroupValid = computed(() => kmode.value !== '3' || !normalizedHubGroup.value || HUB_GROUP_PATTERN.test(normalizedHubGroup.value));

// shz.al 平台密码校验：生效密钥 = KNAME_KEY，缺省复用 KNAME 本身；须 ≥8 字符，
// 否则上报被平台以 `400 Password too short` 拒绝（见 Kisama_agent docs/API.MD「九、KMODE 启动模式」）
const KNAME_KEY_MIN_LEN = 8;
const effectiveKnameKey = computed(() => knameKey.value.trim() || kname.value.trim());
const knameKeyValid = computed(() => kmode.value !== '2' || effectiveKnameKey.value.length >= KNAME_KEY_MIN_LEN);
const knameKeyErrorText = computed(() => knameKey.value.trim()
  ? 'KNAME_KEY 不合法：shz.al 平台要求管理密码 ≥8 字符'
  : 'KNAME 不合法：缺省复用为管理密码时，shz.al 平台要求其 ≥8 字符');
const kmodeInvalid = computed(() => !knameValid.value || !knameKeyValid.value || !khubValid.value || !khubPortsValid.value || !khubGroupValid.value);

// 模式2：控制端按约定 KNAME 直接计算上报查询地址（响应体即隧道域名，未上报时 404）
const shzUrl = computed(() => kname.value.trim() ? `https://shz.al/~${kname.value.trim()}` : '');

// 模式3：按 KHUB + KNAME 推导中继访问地址；shz.al Hub 别名必须等 agent 实际解析后才能确定
const khubIsAlias = computed(() => isShzHubAlias(khub.value.trim()));
const khubUrl = computed(() => {
  if (khubIsAlias.value) return '';
  const hub = normalizeHubIdentity(khub.value.trim());
  return (khubValid.value && hub && kname.value.trim()) ? `${hub}/${kname.value.trim()}` : '';
});

// 按模式生成需注入的环境变量；KMODE=0 或校验失败时返回空数组，产物与旧版完全一致
const kmodeEnvEntries = computed(() => {
  if (kmodeInvalid.value) return [];
  if (kmode.value === '1') {
    const entries = [{ key: 'KMODE', value: kmodeQuic.value ? '1q' : '1' }];
    if (kpath.value.trim()) entries.push({ key: 'KPATH', value: kpath.value.trim() });
    return entries;
  }
  if (kmode.value === '2') {
    const entries = [{ key: 'KMODE', value: kmodeQuic.value ? '2q' : '2' }, { key: 'KNAME', value: kname.value.trim() }];
    if (knameKey.value.trim()) entries.push({ key: 'KNAME_KEY', value: knameKey.value.trim() });
    return entries;
  }
  if (kmode.value === '3') {
    const entries = [
      { key: 'KMODE', value: '3' },
      { key: 'KHUB', value: normalizeHubIdentity(khub.value.trim()) },
      { key: 'KNAME', value: kname.value.trim() }
    ];
    // KHUB_PORTS 归一为无空格逗号清单（空 = 不注入，agent 缺省禁用端口反代）
    const ports = khubPorts.value.trim().split(/[,，\s]+/).filter(Boolean).map(p => /^\d+$/.test(p) ? String(Number(p)) : p).join(',');
    if (ports) entries.push({ key: 'KHUB_PORTS', value: ports });
    // KHUB_GROUP 归一为小写（空 = 不注入，agent 缺省根组）
    if (normalizedHubGroup.value) entries.push({ key: 'KHUB_GROUP', value: normalizedHubGroup.value });
    return entries;
  }
  return [];
});

function restoreKmodeConfig() {
  try {
    const saved = localStorage.getItem(KMODE_STORAGE_KEY);
    if (!saved) return;
    const cfg = JSON.parse(saved);
    if (cfg.kmode === '1' || cfg.kmode === '2' || cfg.kmode === '3' || cfg.kmode === '0') kmode.value = cfg.kmode;
    if (cfg.kmode === '1' || cfg.kmode === '2' || cfg.kmode === '3') lastKmode.value = cfg.kmode;
    if (typeof cfg.kpath === 'string') kpath.value = cfg.kpath;
    if (typeof cfg.kname === 'string') kname.value = cfg.kname;
    if (typeof cfg.knameKey === 'string') knameKey.value = cfg.knameKey;
    if (typeof cfg.kmodeQuic === 'boolean') kmodeQuic.value = cfg.kmodeQuic;
    if (typeof cfg.khub === 'string') khub.value = cfg.khub;
    if (typeof cfg.khubPorts === 'string') khubPorts.value = cfg.khubPorts;
    if (typeof cfg.khubGroup === 'string') khubGroup.value = cfg.khubGroup;
  } catch (e) { /* 忽略损坏的本地配置 */ }
}
watch([kmode, kpath, kname, knameKey, kmodeQuic, khub, khubPorts, khubGroup], () => {
  localStorage.setItem(KMODE_STORAGE_KEY, JSON.stringify({
    kmode: kmode.value, kpath: kpath.value, kname: kname.value, knameKey: knameKey.value, kmodeQuic: kmodeQuic.value,
    khub: khub.value, khubPorts: khubPorts.value, khubGroup: khubGroup.value
  }));
  // 配置同步链路（项目约定 4）：kisama_kmode_config 随 extraStorage 漫游（不在 BUNDLE_EXCLUDED_KEYS），
  // 写入点需接入防抖调度，变更才能触发上云（与 KSTORE 写入点同待遇）
  scheduleConfigSync('agent-download-kmode');
});

// ============ KSTORE 任务持久化（agent 0.5.7+，五语言统一读环境变量；Go 经方式一 .env 包携带） ============
const KSTORE_STORAGE_KEY = 'kisama_kstore_config';

const kstoreEnabled = ref(false);
const kstoreKey = ref('');   // 必填：hex(64字符) 或 std base64（解码后恰 32 字节）；agent 侧唯一密钥来源、不落盘
const kstorePath = ref('');  // 选填：缺省 $HOME/.tmp/store.enc（off/0/none/false 为 agent 端显式关闭，面板不注入即关闭）

// 密钥校验（isValidKstoreKey）已收编至 src/lib/agent-source.ts，与热升级弹窗共用同一口径
const kstoreInvalid = computed(() => kstoreEnabled.value && !isValidKstoreKey(kstoreKey.value.trim()));

// 🎲 CSPRNG 生成 32 字节 hex 密钥（等价 agent README 口径的 openssl rand -hex 32）
function generateKstoreKey() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  kstoreKey.value = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// 开启且密钥合法才产出注入条目；关闭或校验失败返回空数组，产物与旧版完全一致
const kstoreEnvEntries = computed(() => {
  if (!kstoreEnabled.value || kstoreInvalid.value) return [];
  const entries = [{ key: 'KSTORE_KEY', value: kstoreKey.value.trim() }];
  if (kstorePath.value.trim()) entries.push({ key: 'KSTORE', value: kstorePath.value.trim() });
  return entries;
});

function restoreKstoreConfig() {
  try {
    const saved = localStorage.getItem(KSTORE_STORAGE_KEY);
    if (!saved) return;
    const cfg = JSON.parse(saved);
    if (typeof cfg.enabled === 'boolean') kstoreEnabled.value = cfg.enabled;
    if (typeof cfg.key === 'string') kstoreKey.value = cfg.key;
    if (typeof cfg.path === 'string') kstorePath.value = cfg.path;
  } catch (e) { /* 忽略损坏的本地配置 */ }
}
watch([kstoreEnabled, kstoreKey, kstorePath], () => {
  localStorage.setItem(KSTORE_STORAGE_KEY, JSON.stringify({
    enabled: kstoreEnabled.value, key: kstoreKey.value, path: kstorePath.value
  }));
  // 配置同步链路（项目约定 4）：键不在 BUNDLE_EXCLUDED_KEYS，经 extraStorage 随导出/云备份漫游
  // （与 kisama_kmode_config 同待遇）；写入点接入防抖调度，变更才能触发上云
  scheduleConfigSync('agent-download-kstore');
});

// Node.js / Python 文件头注入器（buildJsEnvHeader / buildPyEnvHeader）已收编至
// src/lib/agent-source.ts：公钥与 KMODE/KSTORE 统一走环境变量，与热升级执行器共用同一实现

// Java / Go 定制包不再单独打包 keys/ 目录，公钥随 KMODE/KSTORE 一并写入 .env

// 默认激活 Node.js 标签页
const activeTab = ref('nodejs'); 

// ============ 部署方式折叠面板（方式一默认展开，其余点击标题展开；v-show 保留全部内容） ============
const openMethods = ref<Record<string, boolean>>({
  'nodejs-1': true,
  'python-1': true,
  'go-1': true,
  'java-1': true
});
const isMethodOpen = (key: string): boolean => Boolean(openMethods.value[key]);
const toggleMethod = (key: string) => {
  openMethods.value[key] = !openMethods.value[key];
};

// Java 子版本标签：17 / 11（仅 jar 下载地址目录不同，其余逻辑一致）
const javaSubTab = ref('17');
const activeJavaJar = computed(() => javaSubTab.value === '11' ? REMOTE_PATHS.value.java11Jar : REMOTE_PATHS.value.javaJar);

// Go 子平台标签：Linux x64 / Windows x64——仅影响方式一定制包；
// 远端产物名与 zip 内文件名是两回事：远端为 go/agent（Linux）与 go/agent-windows-amd64.exe（Windows，
// 与 build.sh 产物同名，见 REMOTE_PATHS.goBinary/goWinBinary），zip 内则统一解包为 agent / agent.exe
// （方式二服务脚本仅适用 Linux，随子页签切换为 kisama_service.ps1 的 PowerShell 命令）
const goSubTab = ref<'linux' | 'win64'>('linux');
const activeGoBinary = computed(() => goSubTab.value === 'win64' ? REMOTE_PATHS.value.goWinBinary : REMOTE_PATHS.value.goBinary);
const activeGoEntryName = computed(() => goSubTab.value === 'win64' ? 'agent.exe' : 'agent');

const props = defineProps<{
  globalConfig: {
    ecdsaPublicKey?: string;
    eciesPublicKey?: string;
  }
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const { showToast: showNotification } = useToast();

// 💡 通用下载：Blob → objectURL → 隐形 a.click（原先四个下载函数各抄一份）
function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// 各部署方式通用的 33 字节压缩点 Base64 短格式 ECDSA 公钥
// （转换实现收编在 generate_key.ts：PEM / DER / 65 字节点 / 已压缩点都能归一）
const compressedEcdsaB64 = computed(() => ecdsaToShortPubkeyB64(props.globalConfig.ecdsaPublicKey));

// 🔑 公钥就绪状态（状态行与下载按钮 disabled 链共 8 处复用；未配置时禁用视觉由 .btn.primary:disabled 呈现）
// ECDSA 额外要求能成功归一为短格式，避免按钮可点却生成缺公钥的定制包
const keysReady = computed(() => Boolean(compressedEcdsaB64.value && props.globalConfig.eciesPublicKey));

// ============ 🚀 部署命令计算属性配置区 ============

// 🟢 KMODE+KSTORE 合并注入条目（通用注入点共用：Node/Python 文件头、Java 与 Go 的 .env）；
//    KMODE=0 / KSTORE 关闭或密钥非法时对应段为空，产物与旧版完全一致
const persistEnvEntries = computed(() => [...kmodeEnvEntries.value, ...kstoreEnvEntries.value]);

// 🟢 环境变量附加导出行（方式二 / 方式四 shell 命令共用；Go 方式二用下方 KSTORE 专用行，避免导出不支持的 KMODE）
// 引号策略：KNAME / KNAME_KEY 单引号（KNAME 字符集含 $ 等符号，禁止 shell 展开；KNAME_KEY 用 '\'' 转义防任意密码注入）；
// KMODE 裸值；KPATH / KSTORE / KSTORE_KEY 双引号（路径允许 $HOME 展开，密钥字符集安全）。键序沿用合并条目（KMODE → KPATH → KSTORE_KEY → KSTORE）
const shQuoted = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
const psQuoted = (v: string) => `'${v.replace(/'/g, "''")}'`;

// Go 服务脚本内下载（版本查询 API/raw 与二进制）使用的 GitHub 加速前缀：
// 未启用加速 → 空串（不导出 KISAMA_GH_MIRROR，保持脚本原有直连优先逻辑）；
// 启用加速 → 前缀式节点透传所选前缀，jsDelivr 回退首个前缀镜像以跳过脚本内直连 GitHub
const goMirrorPrefix = computed(() => resolveGhMirrorPrefix(activeAccelerator.value));
const goMirrorExportLine = computed(() =>
  goMirrorPrefix.value ? `export KISAMA_GH_MIRROR=${shQuoted(goMirrorPrefix.value)}` : '');
const goMirrorExportLinePs = computed(() =>
  goMirrorPrefix.value ? `$env:KISAMA_GH_MIRROR = ${psQuoted(goMirrorPrefix.value)}` : '');

const persistExportLines = computed((): string => {
  return persistEnvEntries.value
    .map(({ key, value }) =>
      key === 'KNAME' || key === 'KNAME_KEY' || key === 'KHUB'
        ? `export ${key}=${shQuoted(value)}`
        : key === 'KMODE'
          ? `export ${key}=${value}`
          : `export ${key}="${value}"`
    )
    .join('\n');
});

// 💾 KSTORE 附加导出行（Go 方式二专用：Go 不支持 KMODE，不能复用含 KMODE 的 persistExportLines；
// 服务脚本白名单随后续版本放行 KSTORE/KSTORE_KEY 透传，导出行先随版就位）
const kstoreExportLines = computed((): string =>
  kstoreEnvEntries.value.map(({ key, value }) => `export ${key}="${value}"`).join('\n'));

// 💾 KSTORE PowerShell 导出行（Go 方式二 Windows 子页签专用）
const kstoreExportLinesPs = computed((): string =>
  kstoreEnvEntries.value.map(({ key, value }) => `$env:${key} = "${value}"`).join('\n'));

// 🟢 嵌入对象属性行（Node.js 方式三 require 代码共用）：条件与上同；JS 字符串统一转义 \ 与 '
// （KSTORE 不走此行：js 端 KSTORE 读 process.env 而非 Options.merge，见 nodeEmbedCode 的 process.env 注入行）
const persistObjectLines = computed((): string => {
  const jsStr = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  return persistEnvEntries.value.map(({ key, value }) => `  ${key}: ${jsStr(value)}`).join(',\n');
});

// 🟢 嵌入 os.environ 行（Python 方式三代码共用）：条件与上同；Python 字符串统一转义 \ 与 "
const persistPyEnvLines = computed((): string => {
  const pyStr = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return persistEnvEntries.value.map(({ key, value }) => `os.environ[${pyStr(key)}] = ${pyStr(value)}`).join('\n');
});

// 🟢 Node.js 方式二：npx 动态执行（已配置 KMODE/KSTORE 时附加导出对应环境变量）
const nodeNpxCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  return `export ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\nnpx kisama-agent`;
});
const nodeNpxCopyCmd = computed(() => {
  return `export ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\nnpx kisama-agent`;
});

// 🟢 Node.js 方式三：独立模块嵌入代码（KMODE 合并进 Options 对象；KSTORE 经 process.env 注入——
// js 端 TaskStore 只读 process.env.KSTORE/KSTORE_KEY，不经过 Config.merge）
const nodeEmbedCode = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  const kstoreJsLines = kstoreEnvEntries.value
    .map(e => `process.env[${JSON.stringify(e.key)}] = ${JSON.stringify(e.value)};`).join('\n');
  return `const { main } = require('kisama-agent');${kstoreJsLines ? `\n${kstoreJsLines}` : ''} \nconst Options = { \n  PORT: 8000, \n  ECDSA_PUBLIC_KEY_PEM: '${ecdsa}', \n  ECIES_PUBLIC_KEY_PEM: '${ecies}'${persistObjectLines.value ? `,\n${persistObjectLines.value}` : ''} \n}; \nmain(Options).catch(err => console.error("kisama exit by:", err));`;
});

// 🟢 Node.js 方式四：原一键命令与源码离线下载（已配置 KMODE/KSTORE 时附加导出对应环境变量）
const nodeDeployCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  return `curl -Lo index.js ${REMOTE_PATHS.value.jsScript}\ncurl -Lo package.json ${REMOTE_PATHS.value.packageJson}\nexport ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\nnpm install && node index.js`;
});
const nodeCopyCmd = computed(() => {
  return `curl -Lo index.js ${REMOTE_PATHS.value.jsScript}\ncurl -Lo package.json ${REMOTE_PATHS.value.packageJson}\nexport ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\nnpm install && node index.js`;
});

// 🐍 Python 方式二：环境变量与 pip 包部署（已配置 KMODE/KSTORE 时附加导出对应环境变量）
const pyPipCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '# 请先在设置中配置 ECDSA 公钥';
  const ecies = props.globalConfig.eciesPublicKey || '# 请先在设置中配置 ECIES 公钥';
  return `export ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\npip install kisama-agent\nkisama-agent`;
});
const pyPipCopyCmd = computed(() => {
  return `export ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\npip install kisama-agent\nkisama-agent`;
});

// 🐍 Python 方式三：作为依赖模块嵌入 (对应Node.js逻辑；已配置 KMODE/KSTORE 时追加 os.environ 赋值)
const pyEmbedCode = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '# 请在设置中配置 ECDSA 公钥';
  const ecies = props.globalConfig.eciesPublicKey || '# 请先在设置中配置 ECIES 公钥';
  return `# 1) 先在既有项目的 requirements.txt 中增加依赖
# requirements.txt
kisama-agent

# 2) 再在既有项目代码中嵌入并调用入口函数
import os
import time
import kisama_agent.agent
os.environ["KPORT"] = "8000"
os.environ["ECDSA_PUBKEY"] = "${ecdsa}"
os.environ["ECIES_PUBKEY"] = "${ecies}"${persistPyEnvLines.value ? `\n${persistPyEnvLines.value}` : ''}
kisama_agent.agent.main()
`;
});

// 🐍 Python 方式四：原一键命令与源码离线下载（已配置 KMODE/KSTORE 时附加导出对应环境变量）
const pyDeployCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  return `curl -Lo main.py ${REMOTE_PATHS.value.pyScript}\ncurl -Lo requirements.txt ${REMOTE_PATHS.value.requirements}\nexport ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\npip install -r requirements.txt && python main.py`;
});
const pyCopyCmd = computed(() => {
  return `curl -Lo main.py ${REMOTE_PATHS.value.pyScript}\ncurl -Lo requirements.txt ${REMOTE_PATHS.value.requirements}\nexport ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\npip install -r requirements.txt && python main.py`;
});

// 🐹 Go 方式二：仅注入公钥/端口环境变量，agent 的下载与启动全部交由仓库服务脚本 kisama_service.sh；
// 已配置 KSTORE 时附加导出（KMODE 为 Go 不支持项，不导出；服务脚本白名单随后续版本放行 KSTORE 透传）
const goDeployCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  const mirror = goMirrorExportLine.value ? `\n${goMirrorExportLine.value}` : '';
  return `export ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${kstoreExportLines.value ? `\n${kstoreExportLines.value}` : ''}${mirror}\ncurl -Ls ${REMOTE_PATHS.value.goServiceScript} | bash -s start`;
});
const goCopyCmd = computed(() => {
  const mirror = goMirrorExportLine.value ? `\n${goMirrorExportLine.value}` : '';
  return `export ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${kstoreExportLines.value ? `\n${kstoreExportLines.value}` : ''}${mirror}\ncurl -Ls ${REMOTE_PATHS.value.goServiceScript} | bash -s start`;
});

// 🐹 Go 方式二（Windows x64 子页签）：PowerShell 版——ps1 服务脚本落盘后以 start 子命令执行；
// 用 curl.exe 全名规避 PowerShell 的 curl 别名（Invoke-WebRequest）；-ExecutionPolicy Bypass 防脚本执行策略拦截
const goDeployCmdPs = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  const mirror = goMirrorExportLinePs.value ? `\n${goMirrorExportLinePs.value}` : '';
  return `$env:ECDSA_PUBKEY = "${ecdsa}"\n$env:ECIES_PUBKEY = "${ecies}"\n$env:KPORT = "8000"${kstoreExportLinesPs.value ? `\n${kstoreExportLinesPs.value}` : ''}${mirror}\ncurl.exe -Ls ${REMOTE_PATHS.value.goServiceScriptWin} -o kisama_service.ps1\npowershell -ExecutionPolicy Bypass -File kisama_service.ps1 start`;
});
const goCopyCmdPs = computed(() => {
  const mirror = goMirrorExportLinePs.value ? `\n${goMirrorExportLinePs.value}` : '';
  return `$env:ECDSA_PUBKEY = "${compressedEcdsaB64.value || ''}"\n$env:ECIES_PUBKEY = "${props.globalConfig.eciesPublicKey || ''}"\n$env:KPORT = "8000"${kstoreExportLinesPs.value ? `\n${kstoreExportLinesPs.value}` : ''}${mirror}\ncurl.exe -Ls ${REMOTE_PATHS.value.goServiceScriptWin} -o kisama_service.ps1\npowershell -ExecutionPolicy Bypass -File kisama_service.ps1 start`;
});

// ☕ Java 方式二：加入 KPORT 变量（已配置 KMODE/KSTORE 时附加导出，与方式一 .env 同格式）
const javaDeployCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  return `curl -Lo server.jar ${activeJavaJar.value}\nexport ECDSA_PUBKEY="${ecdsa}"\nexport ECIES_PUBKEY="${ecies}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\njava -jar server.jar`;
});
const javaCopyCmd = computed(() => {
  return `curl -Lo server.jar ${activeJavaJar.value}\nexport ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}"\nexport ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}"\nexport KPORT=8000${persistExportLines.value ? `\n${persistExportLines.value}` : ''}\njava -jar server.jar`;
});

// 🐳 Docker 部署（已合并到 Go 版方式三）：一键命令模板（已配置 KSTORE 时附加 -e 行；s6-overlay 全量透传容器环境变量，无需镜像适配）
const kstoreDockerLines = computed((): string =>
  kstoreEnvEntries.value.map(({ key, value }) => `-e ${key}="${value}"`).join(' \\\n'));
const dockerDeployCmd = computed(() => {
  const ecdsa = compressedEcdsaB64.value || '/* 请先在设置中配置 ECDSA 公钥 */';
  const ecies = props.globalConfig.eciesPublicKey || '/* 请先在设置中配置 ECIES 公钥 */';
  return `docker run -itd \\\n-e ECDSA_PUBKEY="${ecdsa}" \\\n-e ECIES_PUBKEY="${ecies}" \\\n-e KPORT=8000${kstoreDockerLines.value ? ` \\\n${kstoreDockerLines.value} \\\\` : ''} \\\n-p 8000:8000 \\\nghcr.io/liveqte/kisama_agent:latest`;
});
const dockerCopyCmd = computed(() => {
  return `docker run -itd \\\n-e ECDSA_PUBKEY="${compressedEcdsaB64.value || ''}" \\\n-e ECIES_PUBKEY="${props.globalConfig.eciesPublicKey || ''}" \\\n-e KPORT=8000${kstoreDockerLines.value ? ` \\\n${kstoreDockerLines.value} \\\\` : ''} \\\n-p 8000:8000 \\\nghcr.io/liveqte/kisama_agent:latest`;
});

// 🟢 定制包成功提示的注入摘要：KMODE/KSTORE 均未注入时为空串（提示与旧版一致）
const injectedNote = computed(() => {
  const parts: string[] = [];
  // KMODE 取值以实际注入条目为准（模式2 + QUIC 时为 2q，而非裸 kmode 单选值）
  const kmodeEntry = kmodeEnvEntries.value.find(e => e.key === 'KMODE');
  if (kmodeEntry) parts.push(`KMODE=${kmodeEntry.value}`);
  if (kstoreEnvEntries.value.length) parts.push('KSTORE 持久化');
  return parts.length ? `（已注入 ${parts.join(' + ')}）` : '';
});

// ============ Node.js 版下载逻辑 (ZIP 打包) ============
const handleDownloadNodejs = async () => {
  const { ecdsaPublicKey, eciesPublicKey } = props.globalConfig;
  if (!ecdsaPublicKey || !eciesPublicKey) {
    showNotification('❌ 请先在"设置"中配置完整的 ECDSA 和 ECIES 公钥', 'error');
    return;
  }
  showNotification('🔄 正在生成定制版 Node.js 代理包...', 'info');
  try {
    const [jsRes, pkgRes] = await Promise.all([
      fetch(REMOTE_PATHS.value.jsScript),
      fetch(REMOTE_PATHS.value.packageJson)
    ]);
    if (!jsRes.ok) throw new Error(`脚本获取失败: ${jsRes.status}`);
    if (!pkgRes.ok) throw new Error(`package.json获取失败: ${pkgRes.status}`);

    let scriptContent = await jsRes.text();
    const pkgContent = await pkgRes.text();

    // 🔑 公钥与 KMODE/KSTORE 统一走文件头环境变量注入：不再匹配混淆后源码中的占位符文本，
    //    只要 agent 配置读取链仍是「环境变量 → keys/ 文件 → 默认值」即可稳定命中
    const jsInjected = buildJsEnvHeader([
      ...buildPubkeyEnvEntries(compressedEcdsaB64.value, eciesPublicKey),
      ...persistEnvEntries.value
    ], scriptContent);
    if (jsInjected) scriptContent = jsInjected;

    const zipData = {
      'index.js': strToU8(scriptContent), 
      'package.json': strToU8(pkgContent)
    };

    const zipped = zipSync(zipData);
    const blob = new Blob([zipped as any], { type: 'application/zip' });
    downloadBlob('kisama_agent_nodejs.zip', blob);
    
    showNotification('✅ Node.js 定制包下载成功！' + injectedNote.value, 'success');
  } catch (err) {
    console.error('Node.js 下载失败:', err);
    showNotification('❌ 获取远程文件失败', 'error');
  }
};

// ============ Python 版下载逻辑 (ZIP 打包) ============
const handleDownloadPython = async () => {
  const { ecdsaPublicKey, eciesPublicKey } = props.globalConfig;
  if (!ecdsaPublicKey || !eciesPublicKey) {
    showNotification('❌ 请先在"设置"中配置完整的 ECDSA 和 ECIES 公钥', 'error');
    return;
  }
  showNotification('🔄 正在生成定制版 Python 代理包...', 'info');
  try {
    const [pyRes, reqRes] = await Promise.all([
      fetch(REMOTE_PATHS.value.pyScript),
      fetch(REMOTE_PATHS.value.requirements)
    ]);
    if (!pyRes.ok) throw new Error(`脚本获取失败: ${pyRes.status}`);
    if (!reqRes.ok) throw new Error(`requirements获取失败: ${reqRes.status}`);

    let scriptContent = await pyRes.text();
    const reqContent = await reqRes.text();

    // 🔑 同 Node.js：公钥经文件头 os.environ 注入，py 端 _get_config_value 优先读环境变量
    const pyInjected = buildPyEnvHeader([
      ...buildPubkeyEnvEntries(compressedEcdsaB64.value, eciesPublicKey),
      ...persistEnvEntries.value
    ], scriptContent);
    if (pyInjected) scriptContent = pyInjected;

    const zipData = {
      'main.py': strToU8(scriptContent), 
      'requirements.txt': strToU8(reqContent)
    };

    const zipped = zipSync(zipData);
    const blob = new Blob([zipped as any], { type: 'application/zip' });
    downloadBlob('kisama_agent_python.zip', blob);
    
    showNotification('✅ Python 定制包下载成功！' + injectedNote.value, 'success');
  } catch (err) {
    console.error('Python 下载失败:', err);
    showNotification('❌ 获取远程文件失败', 'error');
  }
};

// ============ Go 版下载逻辑 ============
const handleDownloadGo = async () => {
  const { ecdsaPublicKey, eciesPublicKey } = props.globalConfig;
  if (!ecdsaPublicKey || !eciesPublicKey) {
    showNotification('❌ 请先在"设置"中配置完整的 ECDSA 和 ECIES 公钥', 'error');
    return;
  }
  showNotification('🔄 正在生成定制版 Go 代理包...', 'info');
  try {
    // 🎯 仅跟随下载设置解析的 ref 单点下载（不向低版本/预发布回退探测，避免产生大量无效请求）：
    // 远端产物 Linux 为 go/agent、Windows x64 为 go/agent-windows-amd64.exe（与 build.sh 产物同名，
    // 见 activeGoBinary / REMOTE_PATHS）；zip 内文件名则分别为 agent / agent.exe（activeGoEntryName）
    const goRes = await fetch(activeGoBinary.value);
    if (!goRes.ok) throw new Error(`Go 二进制程序获取失败: ${goRes.status}（${activeGoBinary.value}）`);

    const goBinaryUint8 = new Uint8Array(await goRes.arrayBuffer());

    // 💾 .env 配置包（与 Java 版同格式）：公钥（ECDSA 为 33 字节压缩 Base64，Go 环境变量同款格式）
    // 与 KSTORE 任务持久化一并写入 .env，需与 agent 同目录启动；keys/ 目录不再打包——
    // Go agent 读取链为 环境变量 → keys/ 目录，.env 直读随后续版本启用（服务脚本白名单同步放行）
    const goEnvLines = [
      ...kstoreEnvEntries.value.map(e => `${e.key}=${e.value}`),
      `ECDSA_PUBKEY=${compressedEcdsaB64.value}`,
      `ECIES_PUBKEY=${eciesPublicKey}`
    ];
    const zipData = {
      [activeGoEntryName.value]: goBinaryUint8, 
      '.env': strToU8(goEnvLines.join('\n') + '\n')
    };

    const zipped = zipSync(zipData);
    const blob = new Blob([zipped as any], { type: 'application/zip' });
    downloadBlob(goSubTab.value === 'win64' ? 'kisama_agent_go_windows.zip' : 'kisama_agent_go.zip', blob);
    
    showNotification(`✅ Go 定制版配置压缩包（${goSubTab.value === 'win64' ? 'Windows x64' : 'Linux x64'}）下载成功！` + (kstoreEnvEntries.value.length ? '（已写入 KSTORE 持久化配置）' : ''), 'success');
  } catch (err: any) {
    console.error('Go 下载打包失败:', err);
    showNotification('❌ ' + (err.message || '获取远程二进制文件或打包失败'), 'error');
  }
};

// ============ Java 版下载逻辑 ============
const handleDownloadJava = async () => {
  const { ecdsaPublicKey, eciesPublicKey } = props.globalConfig;
  if (!ecdsaPublicKey || !eciesPublicKey) {
    showNotification('❌ 请先在"设置"中配置完整的 ECDSA 和 ECIES 公钥', 'error');
    return;
  }
  showNotification('🔄 正在生成定制版 Java 代理包...', 'info');
  try {
    const javaRes = await fetch(activeJavaJar.value);
    if (!javaRes.ok) throw new Error(`Java 程序包获取失败: ${javaRes.status}`);

    const javaBuffer = await javaRes.arrayBuffer();
    const javaJarUint8 = new Uint8Array(javaBuffer);

    // 公钥与 KMODE/KSTORE 全部通过 .env 注入（与方式二命令行环境变量同格式；ECDSA 为 33 字节压缩 Base64）
    const envLines = [
      ...persistEnvEntries.value.map(e => `${e.key}=${e.value}`),
      `ECDSA_PUBKEY=${compressedEcdsaB64.value}`,
      `ECIES_PUBKEY=${eciesPublicKey}`
    ];
    const zipData = {
      'server.jar': javaJarUint8, 
      '.env': strToU8(envLines.join('\n') + '\n')
    };

    const zipped = zipSync(zipData);
    const blob = new Blob([zipped as any], { type: 'application/zip' });
    downloadBlob(javaSubTab.value === '11' ? 'kisama_agent_java11.zip' : 'kisama_agent_java.zip', blob);
    
    showNotification('✅ Java 定制版配置压缩包下载成功！' + injectedNote.value, 'success');
  } catch (err) {
    console.error('Java 下载打包失败:', err);
    showNotification('❌ 获取远程 Jar 文件或打包失败', 'error');
  }
};

const copyCommand = (cmd: string) => {
  navigator.clipboard.writeText(cmd);
  showNotification('📋 下载命令已复制，可直接粘贴到服务器运行', 'success');
};
</script>

<template>
  <Transition name="modal">
    <div class="modal-overlay" @click.self="emit('close')">
      <div class="modal-content" style="max-width: 900px;">
        <div class="modal-header">
          <div>
            <h3>⬇️ Agent探针下载</h3>
            <p class="hint">
              当前版本: <code>{{ versionRef }}</code>
              <span v-if="usingFallbackTag" class="text-error">（未解析到版本，暂用兜底值）</span>
              <span v-if="activeAccelerator" class="cdn-badge">已走加速</span>
              | <a :href="`https://github.com/${AGENT_REPO}/releases`" target="_blank" class="link">查看更新</a>
              <span class="hint-sep" aria-hidden="true">|</span>
              <span
                class="key-status-pill"
                :class="keysReady ? 'is-ready' : 'is-missing'"
                :title="keysReady ? 'ECDSA / ECIES 公钥已就绪，定制包将自动注入公钥' : '请先到「设置」中生成或填写 ECDSA / ECIES 公钥，否则无法生成定制包'"
              >
                ECDSA / ECIES 公钥: {{ keysReady ? '✅ 已就绪' : '❌ 未在“设置”中配置' }}
              </span>
            </p>
          </div>
          <button class="btn icon" data-ai-id="ai-download-close" @click="emit('close')">×</button>
        </div>

        <div class="tabs-nav">
          <button 
            class="tab-btn" 
            data-ai-id="ai-download-tab-nodejs"
            :class="{ active: activeTab === 'nodejs' }" 
            @click="activeTab === 'nodejs' ? null : activeTab = 'nodejs'"
          >
            📦 Node.js 版
          </button>
          <button 
            class="tab-btn" 
            data-ai-id="ai-download-tab-python"
            :class="{ active: activeTab === 'python' }" 
            @click="activeTab = 'python'"
          >
            🐍 Python 版
          </button>
          <button 
            class="tab-btn" 
            data-ai-id="ai-download-tab-go"
            :class="{ active: activeTab === 'go' }" 
            @click="activeTab = 'go'"
          >
            🐹 Go 版
          </button>
          <button 
            class="tab-btn" 
            data-ai-id="ai-download-tab-java"
            :class="{ active: activeTab === 'java' }" 
            @click="activeTab = 'java'"
          >
            ☕ Java 版
          </button>
          <button 
            class="tab-btn" 
            data-ai-id="ai-download-tab-settings"
            :class="{ active: activeTab === 'settings' }" 
            @click="activeTab = 'settings'"
          >
            ⚙️ 下载设置
          </button>
        </div>

        <div v-if="['nodejs', 'python', 'java'].includes(activeTab)" class="kmode-section">
          <div class="section-header">
            <h4 title="目标机器无公网端口/域名（NAT 后、翼龙容器等）时，可让 agent 经 trycloudflare 临时隧道上线（模式1/2），或注册到自建 kisama-hub 公网中继（模式3）。配置将随方式一定制包自动写入。">
              <label class="kmode-toggle">
                <input type="checkbox" data-ai-id="ai-download-kmode-enabled" v-model="kmodeEnabled" />
                <span>🛣️ KMODE 隧道启动模式 <span class="kmode-badge">0.4.8+</span></span>
              </label>
            </h4>
          </div>
          <div v-if="kmodeEnabled" class="kmode-options">
            <label class="kmode-option"><input type="radio" data-ai-id="ai-download-kmode-1" value="1" v-model="kmode" /> 模式1：域名文件 + stdin 指令</label>
            <label class="kmode-option"><input type="radio" data-ai-id="ai-download-kmode-2" value="2" v-model="kmode" /> 模式2：shz.al 静默上报</label>
            <label class="kmode-option"><input type="radio" data-ai-id="ai-download-kmode-3" value="3" v-model="kmode" /> 模式3：kisama-hub 中继 <span class="kmode-badge">0.6.6+</span></label>
          </div>
          <div v-if="kmode === '1'" class="kmode-fields">
            <label class="kmode-option">
              <input type="checkbox" data-ai-id="ai-download-kmode-quic-1" v-model="kmodeQuic" />
              ⚡ 启动隧道走 QUIC 边缘传输（KMODE=1q）<span class="kmode-badge">0.7.1+</span>
            </label>
            <p class="kmode-url-hint">云边长连接改走 QUIC over UDP/7844（缺省 h2 over TCP/7844）；目标机 UDP 出方向被拦截时 agent 自动回退 h2。域名文件 + stdin 交付行为不变。</p>
            <label class="kmode-field">
              <span>KPATH 域名文件路径（选填，缺省 $HOME/domain.txt）:</span>
              <input type="text" data-ai-id="ai-download-kpath" v-model="kpath" placeholder="$HOME/domain.txt" spellcheck="false" />
            </label>
          </div>
          <div v-if="kmode === '2'" class="kmode-fields">
            <label class="kmode-option">
              <input type="checkbox" data-ai-id="ai-download-kmode-quic" v-model="kmodeQuic" />
              ⚡ 启动隧道走 QUIC 边缘传输（KMODE=2q）<span class="kmode-badge">0.6.2+</span>
            </label>
            <p class="kmode-url-hint">云边长连接改走 QUIC over UDP/7844（缺省 h2 over TCP/7844）；目标机 UDP 出方向被拦截时 agent 自动回退 h2。shz.al 上报与域名交付行为不变。</p>
            <label class="kmode-field">
              <span>KNAME shz.al 自定义名（必填，≥3 字符）:</span>
              <input type="text" data-ai-id="ai-download-kname" v-model="kname" placeholder="env01host" spellcheck="false" />
            </label>
            <label class="kmode-field">
              <span>KNAME_KEY 上报管理密钥（选填，缺省复用 KNAME；≥8 字符）:</span>
              <input type="text" data-ai-id="ai-download-kname-key" v-model="knameKey" placeholder="留空则复用 KNAME" spellcheck="false" />
            </label>
            <div v-if="knameValid && shzUrl" class="kmode-url">
              <div class="kmode-url-row">
                <span>上报域名查询地址:</span>
                <a :href="shzUrl" target="_blank" rel="noopener" class="link">{{ shzUrl }}</a>
                <button class="btn secondary btn-sm" data-ai-id="ai-download-copy-shz" @click="copyCommand(shzUrl)">复制</button>
              </div>
              <p class="kmode-url-hint">agent 部署并上报前访问返回 404，轮询至 200 后响应体即隧道域名；agent 每次重启自动覆盖更新，上报值 7 天后过期。⚠️ 管理密码（KNAME_KEY，缺省复用 KNAME）须 ≥8 字符，否则 shz.al 拒绝上报。</p>
            </div>
            <p v-if="!knameValid" class="kmode-error">❌ KNAME 不合法：需 ≥3 字符，仅限字母数字及 +_-[]*$=@,;/</p>
            <p v-else-if="!knameKeyValid" class="kmode-error">❌ {{ knameKeyErrorText }}</p>
          </div>
          <div v-if="kmode === '3'" class="kmode-fields">
            <label class="kmode-field">
              <span>KHUB hub 地址（必填，http/https）:</span>
              <input type="text" data-ai-id="ai-download-khub" v-model="khub" placeholder="https://hub.example.com" spellcheck="false" />
            </label>
            <label class="kmode-field">
              <span>KNAME hub 注册名（必填，2~63 位小写字母/数字/连字符）:</span>
              <input type="text" data-ai-id="ai-download-kname" v-model="kname" placeholder="env01host" spellcheck="false" />
            </label>
            <label class="kmode-field">
              <span>KHUB_GROUP 节点分组（选填，agent 0.6.10+，1~63 位字母/数字/连字符，留空 = 根组）:</span>
              <input type="text" data-ai-id="ai-download-khub-group" v-model="khubGroup" placeholder="如 edge1；小写注入，仅用于 hub /sub 订阅视图组织" spellcheck="false" />
            </label>
            <label class="kmode-field">
              <span>KHUB_PORTS HUB 组端口白名单（选填，多个端口逗号分隔）:</span>
              <input type="text" data-ai-id="ai-download-khub-ports" v-model="khubPorts" placeholder="如 8000,9000（留空 = 禁用 hub 端口反代）" spellcheck="false" />
            </label>
            <p class="kmode-url-hint">📶 白名单分组管理（0.6.7 续批六）：KHUB_PORTS 只构成 HUB 组 env——仅管控 hub 端口反代（/注册名/端口/*），注册项成立后注册端口自动并入 HUB 组（运行时可经面板「Hub 中继」注册项「✏️ 编辑端口」调整）；本地反代路由（/api/proxy/端口/*）使用独立的本地组 env KPROXY_PORTS，运行时经面板「📡 本地反代」tab 编辑，两组互不影响。</p>
            <div v-if="knameValid && khubIsAlias" class="kmode-url" data-ai-id="ai-download-khub-alias">
              <p class="kmode-url-hint">shz.al Hub 别名仅作为 KHUB 注入，不能直接推导中继地址；注册后在面板「Hub 中继」查看真实中继地址并应用到节点。</p>
            </div>
            <div v-if="knameValid && khubUrl" class="kmode-url">
              <div class="kmode-url-row">
                <span>中继地址:</span>
                <a :href="khubUrl" target="_blank" rel="noopener" class="link">{{ khubUrl }}</a>
                <button class="btn secondary btn-sm" data-ai-id="ai-download-copy-khub-url" @click="copyCommand(khubUrl)">复制</button>
              </div>
              <p class="kmode-url-hint">agent 启动后出站 WebSocket 长连该 hub 注册（注册名在 hub 上全局唯一）；面板把节点地址配为该中继地址即可经 hub 访问（签名路径自动适配）。agent 0.6.6+ 还支持在「内网映射 / Hub 中继」面板运行时动态增删注册。</p>
            </div>
            <p v-if="!khubValid" class="kmode-error">❌ KHUB 不合法：必须以 http:// 或 https:// 开头</p>
            <p v-else-if="!knameValid" class="kmode-error">❌ KNAME 不合法：限 2~63 位小写字母/数字/连字符，以字母或数字开头，且不得为 hub 保留名（api/agents/health/tunnel/static/sub/favicon.ico）</p>
            <p v-else-if="!khubPortsValid" class="kmode-error">❌ KHUB_PORTS 不合法：需为 1~65535 的整数，逗号分隔</p>
            <p v-else-if="!khubGroupValid" class="kmode-error">❌ KHUB_GROUP 不合法：限 1~63 位字母/数字/连字符，以字母或数字开头（留空 = 根组）</p>
          </div>
        </div>

        <div v-if="activeTab !== 'settings'" class="kmode-section">
          <div class="section-header">
            <h4 title="agent 0.5.7 起支持任务定义（启动任务 + 定时任务）AES-256-GCM 加密落盘、重启自动恢复——启动任务离线自治执行、定时任务本地恢复调度。未配置密钥时持久化自动关闭（绝不降级明文落盘）。⚠️ 密钥是唯一解密凭据（仅经环境变量注入、不落盘）：更换密钥后旧存储无法解密（任务被隔离清空、需重新下发），密钥丢失即存储作废，请自行妥善备份；仅存储文件外泄无法还原任务内容。Docker 部署如需跨容器重建保留任务，请自行追加 -v 卷挂载持久化 $HOME/.tmp 目录。">
              <label class="kmode-toggle">
                <input type="checkbox" data-ai-id="ai-download-kstore-enabled" v-model="kstoreEnabled" />
                <span>💾 任务持久化 KSTORE <span class="kmode-badge">0.5.7+</span></span>
              </label>
            </h4>
          </div>
          <div v-if="kstoreEnabled" class="kmode-fields">
            <label class="kmode-field">
              <span>KSTORE_KEY 持久化加密密钥（必填，64 位 hex 或解码后 32 字节的 base64）:</span>
              <div class="kstore-key-row">
                <input type="text" data-ai-id="ai-download-kstore-key" v-model="kstoreKey" placeholder="点击右侧一键生成，或粘贴已有密钥" spellcheck="false" />
                <button type="button" class="btn secondary btn-sm" data-ai-id="ai-download-kstore-gen" @click="generateKstoreKey">🎲 生成随机密钥</button>
              </div>
            </label>
            <label class="kmode-field">
              <span>KSTORE 存储文件路径（选填，缺省 $HOME/.tmp/store.enc，目录自动创建）:</span>
              <input type="text" data-ai-id="ai-download-kstore-path" v-model="kstorePath" placeholder="$HOME/.tmp/store.enc" spellcheck="false" />
            </label>
            <p v-if="kstoreInvalid" class="kmode-error">❌ KSTORE_KEY 不合法：需为 64 位 hex，或标准 base64 且解码后恰为 32 字节</p>
          </div>
        </div>

        <div class="modal-body">
          
          <div v-if="activeTab === 'nodejs'" class="tab-pane">
            <section class="method-card" :class="{ open: isMethodOpen('nodejs-1') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-nodejs-method-1-toggle"
                :aria-expanded="isMethodOpen('nodejs-1')"
                title="自动注入全局公钥，并将 index.js 与 package.json 打包，开箱即用。"
                @click="toggleMethod('nodejs-1')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">📦 方式一：下载定制版压缩包 (推荐)</span>
              </button>
              <div v-show="isMethodOpen('nodejs-1')" class="method-body">
                <div class="method-download-row">
                  <button
                    class="btn primary method-download-btn"
                    data-ai-id="ai-download-generate-nodejs"
                    @click="handleDownloadNodejs"
                    :disabled="!keysReady || kmodeInvalid || kstoreInvalid || sourceInvalid"
                  >
                    📥 生成并下载 Node.js 定制包 (.zip)
                  </button>
                  <span class="method-download-meta">自动注入公钥 · 打包 index.js + package.json</span>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('nodejs-2') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-nodejs-method-2-toggle"
                :aria-expanded="isMethodOpen('nodejs-2')"
                title="利用 npm 全局免安装缓存特征，通过环境变量动态转义注入参数并拉起最新探针；已配置 KMODE/KSTORE 时自动附加导出对应环境变量。"
                @click="toggleMethod('nodejs-2')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">⚡ 方式二：使用 npx 极其轻量部署 (无需下载脚本)</span>
              </button>
              <div v-show="isMethodOpen('nodejs-2')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ nodeNpxCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-npx" @click="copyCommand(nodeNpxCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('nodejs-3') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-nodejs-method-3-toggle"
                :aria-expanded="isMethodOpen('nodejs-3')"
                title="⚠️ 提示：请先确保在您既有项目的 package.json 依赖中手动添加并执行 &quot;kisama-agent&quot;: &quot;latest&quot; 安装；已配置 KMODE 时，对应参数会合并进 Options 对象；已配置任务持久化时，KSTORE 密钥经 process.env 注入。"
                @click="toggleMethod('nodejs-3')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🔌 方式三：作为依赖嵌入现有微服务项目</span>
              </button>
              <div v-show="isMethodOpen('nodejs-3')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ nodeEmbedCode }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-embed" @click="copyCommand(nodeEmbedCode)">复制脚本</button>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('nodejs-4') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-nodejs-method-4-toggle"
                :aria-expanded="isMethodOpen('nodejs-4')"
                title="一键下载原始核心脚本，并通过 Linux 环境变量无感注入公钥特征与服务端口；已配置 KMODE/KSTORE 时自动附加导出对应环境变量。"
                @click="toggleMethod('nodejs-4')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🐧 方式四：一键命令与环境变量离线部署 (源码模式)</span>
              </button>
              <div v-show="isMethodOpen('nodejs-4')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ nodeDeployCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-node-deploy" @click="copyCommand(nodeCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>
          </div>

          <div v-if="activeTab === 'python'" class="tab-pane">
            <section class="method-card" :class="{ open: isMethodOpen('python-1') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-python-method-1-toggle"
                :aria-expanded="isMethodOpen('python-1')"
                title="自动注入全局公钥，并将 main.py 与 requirements.txt 打包，开箱即用。"
                @click="toggleMethod('python-1')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">📦 方式一：下载定制版压缩包 (推荐)</span>
              </button>
              <div v-show="isMethodOpen('python-1')" class="method-body">
                <div class="method-download-row">
                  <button
                    class="btn primary method-download-btn"
                    data-ai-id="ai-download-generate-python"
                    @click="handleDownloadPython"
                    :disabled="!keysReady || kmodeInvalid || kstoreInvalid || sourceInvalid"
                  >
                    📥 生成并下载 Python 定制包 (.zip)
                  </button>
                  <span class="method-download-meta">自动注入公钥 · 打包 main.py + requirements.txt</span>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('python-2') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-python-method-2-toggle"
                :aria-expanded="isMethodOpen('python-2')"
                title="基于官方 PyPI 托管分发，通过标准全局指令与系统环境变量无感映射注册；已配置 KMODE/KSTORE 时自动附加导出对应环境变量。"
                @click="toggleMethod('python-2')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🚀 方式二：使用 pip 安装并一键启动</span>
              </button>
              <div v-show="isMethodOpen('python-2')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ pyPipCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" @click="copyCommand(pyPipCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('python-3') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-python-method-3-toggle"
                :aria-expanded="isMethodOpen('python-3')"
                title="在既有 Python 项目中通过模块方式引用，利用内部作用域注入上下文并调用入口主函数。⚠️ 提示：请先在既有项目的 requirements.txt 中增加 kisama-agent 依赖，并执行 pip install -r requirements.txt 安装；已配置 KMODE/KSTORE 时自动追加对应 os.environ 赋值。"
                @click="toggleMethod('python-3')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🔌 方式三：作为依赖模块嵌入现有 Python 项目</span>
              </button>
              <div v-show="isMethodOpen('python-3')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ pyEmbedCode }}</code>
                  <button class="btn secondary btn-sm copy-btn" @click="copyCommand(pyEmbedCode)">复制脚本</button>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('python-4') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-python-method-4-toggle"
                :aria-expanded="isMethodOpen('python-4')"
                title="从仓库拉取环境和原始主脚本，直接通过标准 Linux 环境变量在运行时动态转义注入公钥与端口；已配置 KMODE/KSTORE 时自动附加导出对应环境变量。"
                @click="toggleMethod('python-4')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🐧 方式四：一键命令与环境变量离线部署 (源码模式)</span>
              </button>
              <div v-show="isMethodOpen('python-4')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ pyDeployCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-py-deploy" @click="copyCommand(pyCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>
          </div>

          <div v-if="activeTab === 'go'" class="tab-pane">
            <div class="subtabs-nav">
              <button class="subtab-btn" data-ai-id="ai-download-subtab-go-linux" :class="{ active: goSubTab === 'linux' }" @click="goSubTab = 'linux'">Linux x64</button>
              <button class="subtab-btn" data-ai-id="ai-download-subtab-go-win64" :class="{ active: goSubTab === 'win64' }" @click="goSubTab = 'win64'">Windows x64</button>
            </div>
            <section class="method-card" :class="{ open: isMethodOpen('go-1') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-go-method-1-toggle"
                :aria-expanded="isMethodOpen('go-1')"
                title="直接通过环境变量注入公钥（🚀 Go 版本已全面同步变更为标准 33字节 压缩 Base64 格式）；agent 核心的下载与启动全部交由仓库内置服务脚本（与 agent 本体同 ref、同加速）：Linux 为 kisama_service.sh（bash -s start），Windows x64 子页签为 kisama_service.ps1（PowerShell 落盘后以 start 执行）。启用下载加速时命令自动导出 KISAMA_GH_MIRROR，服务脚本内版本查询与二进制下载同样跳过 GitHub 直连走加速链（前缀式节点透传所选前缀；jsDelivr 改写式无法作前缀时回退首个 ghproxy 前缀，脚本候选链仍含 jsDelivr）。已配置任务持久化时自动附加导出 KSTORE 环境变量（服务脚本白名单随后续版本放行透传）。"
                @click="toggleMethod('go-1')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🐧 方式一：一键命令与环境变量部署 (推荐)</span>
              </button>
              <div v-show="isMethodOpen('go-1')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ goSubTab === 'win64' ? goDeployCmdPs : goDeployCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-go-deploy" @click="copyCommand(goSubTab === 'win64' ? goCopyCmdPs : goCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('go-2') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-go-method-2-toggle"
                :aria-expanded="isMethodOpen('go-2')"
                title="自动打包远程编译核心（支持 Linux x64 与 Windows x64），公钥（ECDSA 为 33 字节压缩 Base64）与任务持久化一并写入 .env 配置文件，需与 agent 同目录启动。"
                @click="toggleMethod('go-2')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">📦 方式二：下载定制版压缩包</span>
              </button>
              <div v-show="isMethodOpen('go-2')" class="method-body">
                <div class="method-download-row">
                  <button
                    class="btn primary method-download-btn"
                    data-ai-id="ai-download-generate-go"
                    @click="handleDownloadGo"
                    :disabled="!keysReady || kstoreInvalid || sourceInvalid"
                  >
                    📥 生成并下载 Go 定制包 (.zip)
                  </button>
                  <span class="method-download-meta">自动打包远程编译核心（{{ goSubTab === 'win64' ? 'Windows x64' : 'Linux x64' }}）· 公钥与任务持久化写入 .env</span>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('go-3') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-go-method-3-toggle"
                :aria-expanded="isMethodOpen('go-3')"
                title="基于官方 GitHub Container Registry (GHCR) 镜像，通过环境变量在运行时动态转义注入公钥与探针端口；已配置任务持久化时自动附加 -e KSTORE_KEY/KSTORE（s6-overlay 全量透传容器环境变量，无需镜像适配）。"
                @click="toggleMethod('go-3')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🐳 方式三：一键命令与容器化部署 (Docker)</span>
              </button>
              <div v-show="isMethodOpen('go-3')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ dockerDeployCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-docker" @click="copyCommand(dockerCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>
          </div>

          <div v-if="activeTab === 'java'" class="tab-pane">
            <div class="subtabs-nav">
              <button class="subtab-btn" data-ai-id="ai-download-subtab-java17" :class="{ active: javaSubTab === '17' }" @click="javaSubTab = '17'">Java 17</button>
              <button class="subtab-btn" data-ai-id="ai-download-subtab-java11" :class="{ active: javaSubTab === '11' }" @click="javaSubTab = '11'">Java 11</button>
            </div>
            <section class="method-card" :class="{ open: isMethodOpen('java-1') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-java-method-1-toggle"
                :aria-expanded="isMethodOpen('java-1')"
                title="自动打包混淆版 server.jar，公钥（ECDSA 为 33 字节压缩 Base64）与 KMODE/任务持久化一并写入 .env，需与 server.jar 同目录启动。"
                @click="toggleMethod('java-1')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">📦 方式一：下载部署压缩包 (推荐)</span>
              </button>
              <div v-show="isMethodOpen('java-1')" class="method-body">
                <div class="method-download-row">
                  <button
                    class="btn primary method-download-btn"
                    data-ai-id="ai-download-generate-java"
                    @click="handleDownloadJava"
                    :disabled="!keysReady || kmodeInvalid || kstoreInvalid || sourceInvalid"
                  >
                    📥 生成并下载 Java 定制包 (.zip)
                  </button>
                  <span class="method-download-meta">自动打包混淆版 server.jar · 公钥与 KMODE/KSTORE 写入 .env · 启动命令 java -jar server.jar</span>
                </div>
              </div>
            </section>

            <section class="method-card" :class="{ open: isMethodOpen('java-2') }">
              <button
                type="button"
                class="method-header"
                data-ai-id="ai-download-java-method-2-toggle"
                :aria-expanded="isMethodOpen('java-2')"
                title="直接拉取原始核心包，并在 Linux 环境中通过一键组合命令和环境变量注入公钥；已配置 KMODE/KSTORE 时自动附加导出（与方式一 .env 同格式）。"
                @click="toggleMethod('java-2')"
              >
                <span class="method-chevron" aria-hidden="true">▸</span>
                <span class="method-title">🐧 方式二：一键命令与环境变量部署</span>
              </button>
              <div v-show="isMethodOpen('java-2')" class="method-body">
                <div class="code-block">
                  <code class="command-text">{{ javaDeployCmd }}</code>
                  <button class="btn secondary btn-sm copy-btn" data-ai-id="ai-download-copy-java-deploy" @click="copyCommand(javaCopyCmd)">复制全部</button>
                </div>
              </div>
            </section>
          </div>

          <div v-if="activeTab === 'settings'" class="tab-pane">
            <div class="download-section">
              <div class="section-header">
                <h4>🌐 版本来源与下载加速</h4>
                <p class="desc">决定各语言轨道定制包与一键命令拉取的 GitHub 源文件；配置会自动记住。Docker 镜像与 npx / pip 渠道不受影响。</p>
              </div>

              <div class="source-list">
                <div class="source-item">
                  <span class="source-label">版本渠道:</span>
                  <div class="source-radios">
                    <label class="kmode-option"><input type="radio" data-ai-id="ai-download-channel-latest" value="latest" v-model="versionChannel" /> 最新正式版</label>
                    <label class="kmode-option"><input type="radio" data-ai-id="ai-download-channel-prerelease" value="prerelease" v-model="versionChannel" /> 最新 Pre-release</label>
                    <label class="kmode-option"><input type="radio" data-ai-id="ai-download-channel-custom" value="custom" v-model="versionChannel" /> 自选 tag / 分支</label>
                  </div>
                  <input v-if="versionChannel === 'custom'" type="text" data-ai-id="ai-download-custom-ref" v-model="customRef"
                    list="kisama-agent-tags" placeholder="如 0.5.6 或 main" spellcheck="false" class="source-input" />
                  <datalist id="kisama-agent-tags">
                    <option v-for="r in releases" :key="r.tag" :value="r.tag">{{ r.name }}{{ r.prerelease ? ' (预发布)' : '' }}</option>
                  </datalist>
                  <p v-if="versionChannel === 'custom' && !customRef.trim()" class="kmode-error">❌ 请填写 tag 或分支名，否则无法确定下载版本</p>
                  <p v-if="versionChannel !== 'custom'" class="source-resolved">
                    解析为 <code>{{ activeTag || '—' }}</code>
                    <span v-if="versionChannel === 'prerelease' && releases.length && !releases[0].prerelease" class="hint-soft">（仓库暂无预发布版本，等同最新正式版）</span>
                  </p>
                  <p v-if="releasesLoading" class="hint-soft">正在获取版本列表…</p>
                  <p v-else-if="releasesFailed" class="kmode-error">❌ 版本列表获取失败（GitHub API 不可达），可切到「自选 tag / 分支」手动填写，或
                    <button class="btn secondary btn-sm" data-ai-id="ai-download-reload-releases" @click="loadReleases">重试</button>
                  </p>
                </div>

                <div class="source-item">
                  <span class="source-label">GitHub 加速:</span>
                  <label class="kmode-option"><input type="checkbox" data-ai-id="ai-download-use-cdn" v-model="useCdn" /> 通过加速节点拉取源文件</label>
                  <template v-if="useCdn">
                    <select data-ai-id="ai-download-cdn-node" v-model="cdnNodeId" class="source-input">
                      <option v-for="a in GH_ACCELERATORS" :key="a.id" :value="a.id">{{ a.label }}</option>
                    </select>
                    <input v-if="cdnNodeId === 'custom'" type="text" data-ai-id="ai-download-cdn-custom" v-model="cdnCustomBase"
                      placeholder="https://your-proxy.example/" spellcheck="false" class="source-input" />
                    <p v-if="!activeAccelerator" class="kmode-error">❌ 自定义加速前缀不能为空，否则等同直连</p>
                  </template>
                  <p class="hint-soft">ghproxy 前缀式与 jsDelivr 改写式均可用；第三方节点可用性会变动，失败时切回直连。Go 一键部署启用加速时会自动导出 KISAMA_GH_MIRROR，让服务脚本内的版本查询与二进制下载同样走加速。</p>
                </div>
              </div>
            </div>
          </div>

        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
/* 全局 #app { text-align: center } 会让弹窗标题居中错位：页头与主体统一左对齐 */
.modal-header { text-align: left; }
.modal-body { text-align: left; }
.download-section { margin-bottom: 24px; }
.section-header h4 { margin: 0 0 4px 0; color: var(--text); }
/* 说明文字已收进标题 title：用 help 光标提示可悬停查看 */
.section-header h4[title] { cursor: help; }
.desc { font-size: 0.85rem; color: var(--muted); margin-bottom: 12px; }
/* 部署方式折叠卡片（方式一默认展开，其余点击标题展开；v-show 保留全部内容） */
.method-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  margin-bottom: 10px;
  overflow: hidden;
  background: var(--card);
}
.method-card:last-child { margin-bottom: 0; }
.method-header {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: 0.92rem;
  font-weight: 600;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease;
}
.method-header:hover { background: var(--surface-3); }
.method-header:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.method-chevron {
  flex-shrink: 0;
  display: inline-block;
  width: 1em;
  color: var(--muted);
  transition: transform 0.18s ease;
}
.method-card.open .method-chevron { transform: rotate(90deg); }
.method-title { flex: 1; min-width: 0; }
.method-body {
  padding: 12px;
  border-top: 1px solid var(--border);
}
.method-download-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.method-download-btn {
  flex: 0 0 auto;
  min-width: 260px;
  max-width: 100%;
  padding: 10px 18px;
  border-radius: 8px;
  font-weight: 600;
  white-space: normal;
  line-height: 1.35;
  text-align: center;
}
.method-download-meta {
  flex: 1 1 220px;
  min-width: 0;
  font-size: 0.78rem;
  color: var(--muted);
  line-height: 1.5;
}
/* 公钥就绪状态（原四处「方式一」区块内重复展示，收拢到页头「查看更新」后） */
.hint-sep { color: var(--muted); margin: 0 2px; }
.key-status-pill {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 8px;
  border-radius: 4px;
  border: 1px solid transparent;
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1.5;
  vertical-align: baseline;
  word-break: break-word;
}
.key-status-pill.is-ready {
  color: #16a34a;
  background: rgba(22, 163, 74, 0.12);
  border-color: rgba(22, 163, 74, 0.45);
}
.key-status-pill.is-missing {
  color: #dc2626;
  background: rgba(220, 38, 38, 0.12);
  border-color: rgba(220, 38, 38, 0.45);
}
.text-error { color: #dc2626; font-weight: 600; }
/* 🔒 生成按钮禁用态（ECDSA/ECIES 公钥未配置、KMODE/源不合法）：原生 disabled 拦截点击，
   此处补上可辨识视觉——否则主色按钮保持饱和底色 + hover 缩放，形似可点（与 UpdateModal 同款约定） */
.btn.primary:disabled,
.btn.primary:disabled:hover { opacity: 0.55; cursor: not-allowed; transform: none; background: var(--primary); }
.code-block {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  background: var(--surface-2);
  color: var(--text);
  padding: 12px;
  border-radius: 6px;
  gap: 12px;
  border: 1px solid var(--border);
}
.code-block code { user-select: text; }
.code-block code.command-text { color: var(--text-strong); } /* 🚀 核心修复：移除 user-select: all，支持正常拖拽选取，不再一触全选 */
.btn-sm { padding: 4px 10px; font-size: 0.8rem; }
.command-text {
  flex: 1;
  word-break: break-all;
  white-space: pre-wrap; /* 🚀 保留 \n 换行格式 */
  font-size: 0.85rem;
  line-height: 1.6;
}
.copy-btn {
  flex-shrink: 0; 
  padding: 4px 10px;
  font-size: 0.8rem;
  white-space: nowrap; 
  margin-top: 2px;
}
@media (max-width: 768px) {
  .method-header { padding: 10px; font-size: 0.88rem; }
  .method-body { padding: 10px; }
  .method-download-btn { flex: 1 1 100%; min-width: 0; width: 100%; }
  .method-download-meta { flex-basis: 100%; }
}
@media (max-width: 480px) {
  .code-block {
    flex-direction: column;
    align-items: stretch;
  }
  .copy-btn {
    align-self: flex-end;
    margin-top: 8px;
  }
  /* 📱 窄屏只压缩标签内边距与字号，单行滑动行为与桌面一致 */
  .tab-btn {
    padding: 12px 12px;
    font-size: 0.8rem;
  }
}
.tabs-nav {
  display: flex;
  flex-wrap: nowrap;   /* 始终一行：放不下的标签横向滑出，绝不折行 */
  overflow-x: auto;    /* 配合 flex-shrink:0，溢出部分滑动查看而非挤压叠字 */
  scrollbar-width: none;
  gap: 0;              /* 移除间隙，确保无缝平分 */
  padding: 0;          /* 移除左右内边距，占据所有横向空间 */
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  width: 100%;         /* 确保容器宽度 100% */
}
.tabs-nav::-webkit-scrollbar { display: none; }

.tab-btn {
  flex: 1 0 auto;      /* 按文字自然宽度起算，多余空间再平分；shrink:0 保证文字不被挤出按钮框叠压 */
  text-align: center;  
  white-space: nowrap; 
  padding: 14px 12px;  /* 左右留足内边距，相邻标签文字不会贴在一起 */
  border: none;
  background: none;
  cursor: pointer;
  font-size: 0.9rem;
  color: var(--muted);
  border-bottom: 2px solid transparent;
  transition: all 0.2s;
  
  /* 可选：添加按钮间的分割线 */
  border-left: 1px solid transparent; 
}

/* 第一个按钮不需要左边框 */
.tab-btn:not(:first-child) {
  border-left: 1px solid var(--border); 
}

.tab-btn:hover:not(.disabled) { 
  color: var(--primary); 
  background: var(--surface-3); 
}

.tab-btn.active { 
  color: var(--primary); 
  font-weight: 600; 
  border-bottom-color: var(--primary);
  background: var(--btn-bg); /* 激活时背景高亮，增加区分度 */
}

/* --- Java 子版本标签 --- */
.subtabs-nav {
  display: flex;
  gap: 8px;
  margin-bottom: 16px;
}
.subtab-btn {
  padding: 6px 16px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--surface-2);
  cursor: pointer;
  font-size: 0.85rem;
  color: var(--muted);
  transition: all 0.2s;
}
.subtab-btn:hover { color: var(--primary); border-color: var(--primary); }
.subtab-btn.active {
  color: var(--primary);
  font-weight: 600;
  border-color: var(--primary);
  background: var(--btn-bg);
}

/* 💡 原 991-1063 行为整块复制残留（"其他原有样式"与上方 864-922 逐条重复，
   仅 .tabs-nav/.tab-btn 移动端规则独有，已合并进上方 480px 媒体查询） */
/* --- KMODE 隧道配置区 --- */
.kmode-section {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px 14px;
  margin: 12px 0 0;
  text-align: left;
}
/* 标题前启用复选框：勾选才展开子项（KMODE 模式/字段、KSTORE 密钥/路径） */
.kmode-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.kmode-toggle input[type="checkbox"] {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
  accent-color: var(--primary);
  flex-shrink: 0;
}
.kmode-badge {
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--primary);
  border: 1px solid var(--primary);
  border-radius: 4px;
  padding: 1px 6px;
  margin-left: 4px;
  vertical-align: middle;
}
.kmode-options { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 8px; }
.kmode-option {
  display: flex; align-items: center; gap: 4px;
  font-size: 0.85rem; color: var(--text); cursor: pointer;
}
.kmode-fields { display: flex; flex-direction: column; gap: 8px; }
.kmode-field { display: flex; flex-direction: column; gap: 2px; font-size: 0.8rem; color: var(--muted); }
.kmode-field input {
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--text);
  padding: 6px 8px;
  font-size: 0.85rem;
  font-family: monospace;
}
.kmode-field input:focus { outline: none; border-color: var(--primary); }
.kmode-error { color: #dc2626; font-size: 0.8rem; margin: 0; font-weight: 600; }
/* --- KSTORE 密钥行：输入框 + 生成按钮同行 --- */
.kstore-key-row { display: flex; gap: 8px; }
.kstore-key-row input { flex: 1; min-width: 0; }
.kstore-key-row .btn { flex-shrink: 0; white-space: nowrap; }
.kmode-url {
  background: var(--surface-3);
  border: 1px dashed var(--border);
  border-radius: 4px;
  padding: 8px 10px;
}
.kmode-url-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 0.85rem;
  color: var(--muted);
}
.kmode-url-row .link { word-break: break-all; font-family: monospace; }
.kmode-url-hint { font-size: 0.75rem; color: var(--muted); margin: 6px 0 0; }
/* --- 下载设置：版本来源与加速（纵向排列） --- */
.source-list { display: flex; flex-direction: column; gap: 18px; }
.source-item { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.source-label { font-size: 0.8rem; color: var(--muted); font-weight: 600; }
.source-radios { display: flex; flex-direction: column; gap: 4px; }
.source-input {
  width: 100%;
  max-width: 420px;
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--text);
  padding: 6px 8px;
  font-size: 0.85rem;
  font-family: monospace;
}
.source-input:focus { outline: none; border-color: var(--primary); }
.source-resolved { font-size: 0.78rem; color: var(--muted); margin: 0; word-break: break-all; }
.hint-soft { font-size: 0.75rem; color: var(--muted); margin: 0; }
.cdn-badge {
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--primary);
  border: 1px solid var(--primary);
  border-radius: 4px;
  padding: 1px 6px;
  margin-left: 4px;
  vertical-align: middle;
}
@media (max-width: 480px) {
  .kmode-section { margin: 12px 0 0; }
  .kmode-options { flex-direction: column; gap: 6px; }
  .kstore-key-row { flex-direction: column; align-items: stretch; }
}
</style>