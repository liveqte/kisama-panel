<script setup lang="ts">
import { ref, shallowRef, watch, computed, onMounted, onUnmounted } from 'vue';
import DialogModal from './DialogModal.vue';
import { AgentClient, createClientForNode, BASEINFO_TRUST_TTL_MS } from '../lib/agent-client';
import { getVersionSuffix, isVersionGreater } from '../lib/version';
import { isSourceConfigInvalid, readAgentSourceConfig, resolveSourceRef, PERSIST_ENV_KEYS, isValidKstoreKey, type PersistEnvEntry } from '../lib/agent-source';
import { readRemotePersistEntries } from '../lib/update';
import { useDirPicker } from '../composables/useDirPicker';
import { useToast } from '../composables/useToast';

const { showToast } = useToast();
import type { AgentNode } from '../types';

// ==================== 1. 契约定义 ====================
const props = defineProps<{
  visible: boolean;
  node: AgentNode;
  globalConfig: { ecdsaPrivateKey?: string; eciesPrivateKey?: string };
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'confirm', payload: { agentType: string; primaryFile: string; secondaryFile?: string; persistEntries?: PersistEnvEntry[] }): void;
  (e: 'cancel'): void;
}>();

// ==================== 2. 状态保持变量 ====================
const isLoading = ref(false);
const errorMsg = ref('');
const remoteFiles = ref<string[]>([]);
const detectedType = ref<'nodejs' | 'python' | 'go' | 'java' | 'unknown'>('unknown');
/** 节点升级能力：managed=0.7.3+ 管理器在线切换 / alone=0.7.3+ 单进程 / legacy=未提供升级路由 / unknown=探测失败 */
const upgradeMode = ref<'loading' | 'managed' | 'alone' | 'legacy' | 'unknown'>('loading');

const selectedPrimaryFile = ref('');   // 主脚本/二进制
const selectedSecondaryFile = ref(''); // 配套依赖环境

// ==================== 🔁 版本对齐（从哪个版本升到哪个版本） ====================
// 💡 当前版本以节点 /api/baseinfo 实时回包为准——旧版 agent 的面板缓存 baseinfo 可能滞后，
//    探测握手时顺手无脑取回包里的 version（失败则回退节点缓存的 baseinfo 版本）
const currentVersion = ref(props.node.baseinfo?.version || '');
// 目标轨道版本：与 update.ts 执行器完全同源（共用 Agent 下载设置的渠道解析）
const targetVersion = ref('');
const targetState = ref<'loading' | 'ok' | 'failed' | 'unconfigured'>('loading');
/** 目标轨道是否为可比较的版本号（release tag / 自定义渠道填了版本样式 tag；纯分支名如 main 不可比） */
const targetIsVersion = ref(false);

/** 版本号展示统一补 v 前缀（节点回包 "0.4.6-js" → "v0.4.6-js"） */
const fmtVersion = (v: string) => (!v || /^v/i.test(v) ? v : `v${v}`);
/** 轨道 ref 是否是版本样式（允许一个 - 后缀，"0.5.1-rc1" 可比、"main" 不可比） */
const isVersionLikeRef = (refStr: string) => /^v?\d+(\.\d+){1,2}(-[A-Za-z0-9._-]+)?$/i.test(refStr.trim());

/** 解析云端目标轨道：渠道由 Agent 下载设置（localStorage）决定，与执行器 resolveSourceRef 同源 */
const resolveTargetVersion = async () => {
  targetState.value = 'loading';
  const cfg = readAgentSourceConfig();
  if (isSourceConfigInvalid(cfg)) {
    targetVersion.value = '';
    targetState.value = 'unconfigured';
    return;
  }
  try {
    const refStr = await resolveSourceRef(cfg);
    targetVersion.value = refStr;
    targetIsVersion.value = isVersionLikeRef(refStr);
    targetState.value = 'ok';
  } catch (err) {
    console.warn('[Update Probe] 云端目标版本解析失败:', err);
    targetState.value = 'failed';
  }
};

// 版本号展示文案
const currentVersionDisplay = computed(() => (currentVersion.value ? fmtVersion(currentVersion.value) : '未知'));
const targetVersionDisplay = computed(() => {
  switch (targetState.value) {
    case 'loading': return '解析中…';
    case 'failed': return '解析失败（启动升级时会重试）';
    case 'unconfigured': return '下载源未配置（启动升级会被中止）';
    default: return targetIsVersion.value ? fmtVersion(targetVersion.value) : `自定义轨道 ${targetVersion.value}`;
  }
});

// 🚫 同版本锁定：目标为可比版本且不高于当前版本（节点已对齐或领先于云端轨道）→ 全表单 + 确认钮禁用
//    当前/目标任一未知或目标为分支轨道时不锁定（无法判定，交由执行器原有流程）
const sameVersion = computed(() =>
  targetState.value === 'ok'
  && targetIsVersion.value
  && !!currentVersion.value
  && !isVersionGreater(targetVersion.value, currentVersion.value)
);

const upgradeModeLabel = computed(() => {
  switch (upgradeMode.value) {
    case 'managed': return '🛡 管理器模式 · 在线切换';
    case 'alone': return '单进程模式 · 仅文件覆盖';
    case 'legacy': return '旧版 · 仅文件覆盖';
    case 'loading': return '升级能力探测中…';
    default: return '升级能力未探测';
  }
});

const upgradeModeTitle = computed(() => {
  switch (upgradeMode.value) {
    case 'managed':
      return 'Agent 0.7.3+ 管理器模式：通过 GET/POST /api/upgrade 暂存并由管理器健康门控切换新版本，失败自动回滚';
    case 'alone':
      return 'Agent 0.7.3+ 以 --alone 单进程运行：/api/upgrade 返回 409，无法在线切换，只能覆盖文件并依赖外部守护进程重启';
    case 'legacy':
      return '未探测到 /api/upgrade 路由（旧版 Agent）：沿用覆盖主文件流程，需外部守护进程重启';
    default:
      return '未能探测 /api/upgrade 升级状态，启动升级时会再次探测';
  }
});

const upgradeNotice = computed(() => {
  switch (upgradeMode.value) {
    case 'managed':
      return '✅ 节点运行于 0.7.3+ 管理器模式：启动升级后由管理器暂存并切换到新版本，30 秒健康门控通过才算成功，失败自动回滚；切换瞬间连接会短暂中断，无需外部守护进程重启。';
    case 'alone':
      return '⚠️ 节点运行于 --alone 单进程模式，不支持在线切换，将沿用覆盖文件流程；请确保 systemd / pm2 等守护机制能拉起进程，否则文件覆盖后可能失联。';
    default:
      return '⚠️ 旧版节点仅支持覆盖文件：请确保远端有守护机制（systemd / pm2）能拉起进程，否则文件覆盖后可能失联；NAT/回环网络中升级瞬时波动会造成重连间隙；依赖清单重写后若三方依赖缺失且无法自动热修复，进程可能初始化失败。';
  }
});

// 远程 file 浏览器：显隐状态本地维护；路径/条目/加载态/历史由 useDirPicker 提供
const showFilePicker = ref(false);
/** 环境探测建立的会话客户端，供文件浏览与探测复用 */
const envClient = shallowRef<AgentClient | null>(null);

// 💡 ✨ 规范的分布式多环境文件夹定性函数
const isDirectory = (file: any) => {
  if (!file) return false;
  const t = String(file.type || '').toLowerCase();
  return t === 'dir' || t === 'directory';
};

// ==================== 3. 核心计算属性 ====================
const filteredPrimaryOptions = computed(() => {
  const list = remoteFiles.value;
  switch (detectedType.value) {
    case 'nodejs':
      return list.filter(name => name.endsWith('.js'));
    case 'python':
      return list.filter(name => name.endsWith('.py'));
    case 'go':
      return list.filter(name => !name.includes('.') && !['makefile', 'readme', 'license', 'go.mod', 'go.sum'].includes(name.toLowerCase()));
    case 'java':
      return list.filter(name => name.endsWith('.jar'));
    default:
      return list;
  }
});

// ==================== 4. 多维自适应环境探测与资产列表拉取 ====================
const probeRemoteEnvironment = async () => {
  if (!props.visible || !props.node) return;

  isLoading.value = true;
  errorMsg.value = '';
  remoteFiles.value = [];
  detectedType.value = 'unknown';
  upgradeMode.value = 'loading';
  selectedPrimaryFile.value = '';
  selectedSecondaryFile.value = '';

  const versionStr = currentVersion.value || '';
  if (versionStr.includes('-')) {
    const suffix = getVersionSuffix(versionStr);
    if (suffix === 'js' || suffix === 'nodejs') {
      detectedType.value = 'nodejs';
    } else if (suffix === 'py' || suffix === 'python') {
      detectedType.value = 'python';
    } else if (suffix === 'go') {
      detectedType.value = 'go';
    } else if (suffix === 'java') {
      detectedType.value = 'java';
    }
  }

  try {
    const client = createClientForNode(props.node, props.globalConfig);
    envClient.value = client;

    try {
      // 💡 旧版本以 /api/baseinfo 实时回包为准：回包 version 即当前版本（回包比面板缓存新鲜）
      const info = await client.getBaseInfo();
      if (info?.version) currentVersion.value = info.version;
      // 0.7.3+ 升级能力探测：managed 走 /api/upgrade 在线切换；alone 不支持；404=旧版无路由
      try {
        const upgrade = await client.getUpgradeStatus();
        upgradeMode.value = upgrade?.mode === 'managed' || upgrade?.mode === 'alone' ? upgrade.mode : 'legacy';
      } catch (upgradeErr: any) {
        upgradeMode.value = upgradeErr?.statusCode === 404 ? 'legacy' : 'unknown';
      }
      const res = await client.listFiles('./', false);
      if (res.status !== 'ok') {
        throw new Error(res.message || res.error || res.reason || '代理端未返回目录状态');
      }
      remoteFiles.value = (res.files || []).map((f: any) => f.name);
    } catch (fileErr) {
      console.warn('[Update Probe] 远端核心文件资产列表扫描受限，将依赖版本特征与默认值兜底:', fileErr);
    }
  } catch (err: any) {
    console.error('[Update Probe] 远程网络通信中断:', err);
    if (upgradeMode.value === 'loading') upgradeMode.value = 'unknown';
    if (detectedType.value === 'unknown') {
      errorMsg.value = `❌ 远程环境探针全面断开，且无法从节点版本号中识别环境: ${err.message || err}`;
    }
  }

  const lowerNames = remoteFiles.value.map(name => name.toLowerCase());
  if (detectedType.value === 'unknown') {
    if (lowerNames.includes('package.json') || lowerNames.includes('index.js')) {
      detectedType.value = 'nodejs';
    } else if (lowerNames.includes('requirements.txt') || lowerNames.includes('main.py') || lowerNames.includes('app.py')) {
      detectedType.value = 'python';
    } else if (lowerNames.includes('server.jar')) {
      detectedType.value = 'java';
    } else if (lowerNames.includes('agent')) {
      detectedType.value = 'go';
    }
  }

  syncDefaultFileNames();
  isLoading.value = false;
};

const syncDefaultFileNames = () => {
  if (detectedType.value === 'nodejs') {
    selectedPrimaryFile.value = remoteFiles.value.find(n => n.toLowerCase() === 'index.js') || remoteFiles.value.find(n => n.endsWith('.js')) || 'index.js';
    selectedSecondaryFile.value = 'package.json';
  } else if (detectedType.value === 'python') {
    selectedPrimaryFile.value = remoteFiles.value.find(n => n.toLowerCase() === 'main.py') || remoteFiles.value.find(n => n.toLowerCase() === 'app.py') || remoteFiles.value.find(n => n.endsWith('.py')) || 'main.py';
    selectedSecondaryFile.value = 'requirements.txt';
  } else if (detectedType.value === 'java') {
    selectedPrimaryFile.value = remoteFiles.value.find(n => n.toLowerCase() === 'server.jar') || 'server.jar';
    selectedSecondaryFile.value = '';
  } else if (detectedType.value === 'go') {
    selectedPrimaryFile.value = remoteFiles.value.find(n => n.toLowerCase() === 'agent') || 'agent';
    selectedSecondaryFile.value = '';
  }
};

// ==================== 📡 远程资产浏览与深度下钻 ====================
// 💡 浏览会话复用环境探测建立的会话客户端（envClient），不再每次进目录 new AgentClient + 握手
const filePicker = useDirPicker(
  () => envClient.value,
  (m) => {
    showToast(m, 'error');
    showFilePicker.value = false;
  }
);
const { currentPath: pickerPath, entries: pickerFiles, loading: isPickerLoading, history: pickerPathHistory, enter: pickerEnter, back: pickerBack } = filePicker;

const openRemoteFilePicker = async () => {
  if (!envClient.value) {
    // 环境探测尚未建立会话（如探针被跳过）时补一次握手。
    // 🔀 带新鲜度窗口的补握手：本轮探测刚刚实时拉过 baseinfo 时直接命中实例缓存，零网络；
    //    真缺失/过期才走网络握手（不改变探测阶段"实时版本号"语义——那里的调用不走缓存）。
    envClient.value = createClientForNode(props.node, props.globalConfig);
    await envClient.value.getBaseInfo({ maxAgeMs: BASEINFO_TRUST_TTL_MS });
  }
  showFilePicker.value = true;
  await filePicker.open('./');
};

// 检查文件是否符合当前语言规则约束
const isFileCompliantWithTrack = (filename: string): boolean => {
  const lower = filename.toLowerCase();
  switch (detectedType.value) {
    case 'nodejs': return lower.endsWith('.js');
    case 'python': return lower.endsWith('.py');
    case 'go': return !lower.includes('.') && !['makefile', 'readme', 'license', 'go.mod', 'go.sum'].includes(lower);
    case 'java': return lower.endsWith('.jar');
    default: return true;
  }
};

// ==================== 🔑 节点现有环境变量（KMODE/KSTORE）解析与编辑 ====================
// 升级前解析原主文件头注入的部署配置供预览/编辑；启动升级时按面板当前内容写回新版本文件头。
// 只呈现节点上实际存在的配置——不读面板侧 Agent 下载设置，避免面板当前改动污染其他节点。
const persistRows = ref<PersistEnvEntry[]>([]);
const persistLoading = ref(false);
const persistError = ref('');
const persistTouched = ref(false); // 用户增删过行：读取失败时区分「用户显式配置」与「未读到、升级时自动重试」
const newPersistKey = ref('');
const newPersistValue = ref('');

const headerInjectTrack = computed(() => detectedType.value === 'nodejs' || detectedType.value === 'python');
const availablePersistKeys = computed(() => PERSIST_ENV_KEYS.filter(k => !persistRows.value.some(r => r.key === k)));
const invalidKstoreKeyRow = computed(() =>
  persistRows.value.some(r => r.key === 'KSTORE_KEY' && r.value.trim() !== '' && !isValidKstoreKey(r.value.trim()))
);

const refreshPersistEntries = async () => {
  const file = selectedPrimaryFile.value;
  if (!props.visible || !headerInjectTrack.value || !file) return;
  // 每轮探测独立持有一个 AbortController：主文件切换/弹窗关闭时取消旧流，
  // 避免「升级覆盖写入」与「原文件下载」并行（Agent 端按旧 size 声明 Content-Length）
  persistProbeAbort?.abort();
  const abort = new AbortController();
  persistProbeAbort = abort;
  persistLoading.value = true;
  persistError.value = '';
  try {
    if (!envClient.value) {
      // 环境探测未建立会话（探针阶段失败）时补握手，口径同 openRemoteFilePicker 的补握手
      envClient.value = createClientForNode(props.node, props.globalConfig);
      await envClient.value.getBaseInfo({ maxAgeMs: BASEINFO_TRUST_TTL_MS });
    }
    const entries = await readRemotePersistEntries(envClient.value, file, abort.signal);
    if (abort.signal.aborted || selectedPrimaryFile.value !== file) return; // 已取消/主文件已切换：结果作废
    persistRows.value = entries.map(e => ({ ...e }));
    persistTouched.value = false;
  } catch (err: any) {
    if (abort.signal.aborted) return; // 主动取消：静默收尾，不写错误态
    if (selectedPrimaryFile.value !== file) return;
    persistError.value = err?.message || String(err);
    persistRows.value = [];
    persistTouched.value = false;
  } finally {
    if (persistProbeAbort === abort) {
      persistProbeAbort = null;
      if (selectedPrimaryFile.value === file) persistLoading.value = false;
    }
  }
};

// 主文件/轨道变化后自动重新解析（600ms 防抖：手动输入文件名的逐字符敲击只触发最后一次）
let persistProbeTimer: ReturnType<typeof setTimeout> | null = null;
let persistProbeAbort: AbortController | null = null;
watch([detectedType, selectedPrimaryFile], () => {
  if (persistProbeTimer) { clearTimeout(persistProbeTimer); persistProbeTimer = null; }
  // 输入变化后旧结果已无意义：立即取消在飞探测流，不能让它与后续升级写入交叉
  persistProbeAbort?.abort();
  persistProbeAbort = null;
  persistRows.value = [];
  persistError.value = '';
  persistTouched.value = false;
  if (!headerInjectTrack.value || !selectedPrimaryFile.value) return;
  persistLoading.value = true;
  persistProbeTimer = setTimeout(() => { persistProbeTimer = null; refreshPersistEntries(); }, 600);
});

const addPersistRow = () => {
  const key = newPersistKey.value;
  const value = newPersistValue.value.trim();
  if (!key || !value || persistRows.value.some(r => r.key === key)) return;
  persistRows.value.push({ key, value });
  persistTouched.value = true;
  newPersistKey.value = '';
  newPersistValue.value = '';
};

const removePersistRow = (idx: number) => {
  persistRows.value.splice(idx, 1);
  persistTouched.value = true;
};

/** 组装确认载荷的注入集：清空值的行 = 不再注入该变量；读取失败且用户未增删过行时传 undefined（执行器升级时自动重试提取） */
const buildConfirmPersistEntries = (): PersistEnvEntry[] | undefined => {
  if (!headerInjectTrack.value) return undefined;
  if (!persistTouched.value && persistError.value) return undefined;
  return persistRows.value
    .map(r => ({ key: r.key, value: r.value.trim() }))
    .filter(r => r.value !== '');
};

const handlePickerItemClick = async (item: any) => {
  // 💡 ✨ 使用规范的 isDirectory 刚性判定
  if (isDirectory(item)) {
    const base = pickerPath.value.replace(/\/+$/, '');
    await pickerEnter(`${base}/${item.name}/`);
  } else {
    if (!isFileCompliantWithTrack(item.name)) {
      showToast(`⚠️ 策略拒绝：当前处于 ${detectedType.value.toUpperCase()} 体系，您只能指定并覆盖与之对等的脚本或组件包！`, 'error');
      return;
    }
    
    // 💡 ✨ 清洗拼接路径，防止未定义函数崩溃，完美生成带子目录层级的更新相对路径
    if (pickerPath.value === './' || pickerPath.value === '.') {
      selectedPrimaryFile.value = item.name;
    } else {
      let cleanDir = pickerPath.value.startsWith('./') ? pickerPath.value.substring(2) : pickerPath.value;
      if (cleanDir && !cleanDir.endsWith('/')) {
        cleanDir += '/';
      }
      selectedPrimaryFile.value = `./${cleanDir}${item.name}`;
    }
    showFilePicker.value = false;
  }
};

const handlePickerBack = async () => {
  await pickerBack();
};

watch(detectedType, () => {
  syncDefaultFileNames();
  if (detectedType.value !== 'unknown' && errorMsg.value.includes('无法自动识别')) {
    errorMsg.value = '';
  }
});

onMounted(() => {
  probeRemoteEnvironment();
  // 目标轨道版本解析与节点探测并行互不阻塞（解析失败只影响展示与同版本判定，不拦升级）
  resolveTargetVersion();
});

onUnmounted(() => {
  // 弹窗关闭（确认/暂缓/点 X 均导致卸载）即取消在飞的探测下载：
  // 旧实现组件销毁不取消 fetch，探测流会横跨确认后的 /api/fileraw 覆盖写入，
  // 读到被截断的主文件 → h11 "Too little data for declared Content-Length"
  if (persistProbeTimer) { clearTimeout(persistProbeTimer); persistProbeTimer = null; }
  persistProbeAbort?.abort();
  persistProbeAbort = null;
});

const handleConfirm = () => {
  if (sameVersion.value) {
    showToast('⛔ 节点已与云端目标版本对齐，同版本禁止重复升级！', 'info');
    return;
  }
  // 探测未落地时 persistRows 还是空集，确认会把 KMODE/KSTORE 静默丢成「无注入」，
  // 且下载流仍在飞行；此处兜底拒绝（按钮同时置灰）
  if (persistLoading.value) {
    showToast('⏳ 正在读取节点现有环境变量配置，请稍候再启动升级', 'info');
    return;
  }
  if (detectedType.value === 'unknown') {
    showToast('请先手动选择该节点的运行环境类型！', 'info');
    return;
  }
  if (!selectedPrimaryFile.value) {
    showToast('请先指定需要覆盖的核心主文件名！', 'info');
    return;
  }
  if (invalidKstoreKeyRow.value) {
    showToast('⛔ KSTORE_KEY 格式非法（需 64 位 hex 或解码后恰 32 字节的 base64），请修正后再启动升级！', 'error');
    return;
  }

  emit('confirm', {
    agentType: detectedType.value,
    primaryFile: selectedPrimaryFile.value,
    secondaryFile: selectedSecondaryFile.value || undefined,
    persistEntries: buildConfirmPersistEntries()
  });
  emit('update:visible', false);
};

const handleCancel = () => {
  emit('cancel');
  emit('update:visible', false);
};
</script>

<template>
  <DialogModal
    :model-value="visible"
    title="远端代理端全自动在线热升级"
    width="large"
    auto-height
    confirm-text="锁定目标并启动升级"
    cancel-text="暂缓操作"
    @confirm="handleConfirm"
    @cancel="handleCancel"
    @update:model-value="emit('update:visible', $event)"
  >
    <!-- 🔒 自定义底栏：同版本时确认钮禁用并改写文案（AI 助手按 ai-dialog-confirm 锚点定位） -->
    <template #actions>
      <button class="btn secondary" data-ai-id="ai-dialog-cancel" @click="handleCancel">暂缓操作</button>
      <button class="btn primary" data-ai-id="ai-dialog-confirm" :disabled="sameVersion || persistLoading" @click="handleConfirm">
        {{ sameVersion ? '✅ 已对齐，无需升级' : '锁定目标并启动升级' }}
      </button>
    </template>

    <div class="update-panel-container">
      
      <div class="audit-section">
        <!-- 🎯 合并行：探测状态/轨道徽章 + 版本对齐（当前 ➜ 目标）——旧啰嗦装配文案已删除 -->
        <div class="audit-row" data-ai-id="ai-update-version" :class="{ locked: sameVersion }">
          <div v-if="isLoading" class="loading-bar">
            <span class="spinner">⏳</span> 正在审计远端根目录环境资产名录，请稍候...
          </div>
          <div v-else-if="errorMsg" class="error-banner">
            {{ errorMsg }}
          </div>
          <span v-else class="badge-type" :class="detectedType">
            轨道：{{ detectedType.toUpperCase() }} 体系
          </span>
          <span class="v-note node-name">📡 {{ node?.name }}</span>
          <span class="v-chip v-current" title="以节点 /api/baseinfo 实时回包为准，探测失败时回退面板缓存的 baseinfo 版本">当前 {{ currentVersionDisplay }}</span>
          <span class="v-arrow">➜</span>
          <span class="v-chip v-target" title="目标轨道与 Agent 下载设置的版本渠道完全同源：正式版最新 / 预发布最新 / 自定义 tag 或分支">目标 {{ targetVersionDisplay }}</span>
          <span v-if="!isLoading && !errorMsg" class="v-chip v-mode" :class="upgradeMode" :title="upgradeModeTitle">{{ upgradeModeLabel }}</span>
          <span v-if="sameVersion" class="v-note">🔒 当前版本已不落后于目标轨道，同版本禁止重复升级（面板已锁定）</span>
        </div>
      </div>

      <div v-if="!isLoading" class="custom-file-zone" :class="{ locked: sameVersion }">
        <h4>🎯 覆盖目标资产指定</h4>

        <div class="form-group">
          <label>1. 目标运行环境轨道体系：</label>
          <select v-model="detectedType" class="custom-select" :disabled="sameVersion">
            <option value="unknown" disabled>⚠️ 未能识别，请手动选择...</option>
            <option value="nodejs">Node.js 导轨 (文件头注入公钥)</option>
            <option value="python">Python 导轨 (文件头注入公钥 / Unicode 混淆产物)</option>
            <option value="go">Go 静态编译导轨 (2MB分块流式灌录)</option>
            <option value="java">Java 字节码导轨 (全量混淆类重写架构)</option>
          </select>
        </div>

        <div class="form-row">
          
          <div class="form-group flex-1">
            <label>2. 主实体核心文件覆盖对象：</label>
            
            <div class="input-group">
              <select
                v-if="filteredPrimaryOptions.length > 0 && (!selectedPrimaryFile || filteredPrimaryOptions.includes(selectedPrimaryFile))"
                v-model="selectedPrimaryFile"
                class="custom-select-grouped"
                :disabled="sameVersion"
              >
                <option v-for="name in filteredPrimaryOptions" :key="name" :value="name">
                  {{ name }} (根目录检测存在)
                </option>
              </select>

              <input
                v-else
                type="text"
                v-model="selectedPrimaryFile"
                class="custom-input-grouped"
                placeholder="例如: main.py / server.jar"
                :disabled="sameVersion"
              />
              <button type="button" class="file-browse-btn" data-ai-id="ai-update-browse" :disabled="sameVersion" @click="openRemoteFilePicker">
                📁 浏览服务器
              </button>
            </div>
          </div>

          <div v-if="detectedType === 'nodejs' || detectedType === 'python'" class="form-group flex-1">
            <label>3. 配套环境依赖清单（自动对齐）：</label>
            <input
              type="text"
              v-model="selectedSecondaryFile"
              class="custom-input readonly-style"
              placeholder="不需要更新依赖文件可留空"
              :disabled="sameVersion"
            />
          </div>
        </div>
        
        <p class="input-hint">
          * 约束策略：{{ detectedType === 'nodejs' ? '约束指定为 *.js 核心脚本' : detectedType === 'python' ? '约束指定为 *.py 核心脚本' : detectedType === 'go' ? '核心可执行文件通常无扩展名' : detectedType === 'java' ? '刚性指定为 *.jar 字节码包' : '请手动输入或选择文件名' }}。
        </p>
      </div>

      <!-- 🔑 节点现有环境变量（KMODE/KSTORE）：解析原文件头 → 面板可编辑 → 升级时按当前内容写回新版本文件头 -->
      <div v-if="headerInjectTrack && !isLoading" class="persist-zone" data-ai-id="ai-update-persist" :class="{ locked: sameVersion }">
        <h4>🔑 节点现有环境变量（KMODE / KSTORE）</h4>
        <p class="persist-hint">
          公钥始终按控制端当前配置写入新版本文件头（ECDSA 为 33 字节压缩 Base64 短格式，ECIES 为压缩 Base64）；下方为已自动解析的原主文件头 KMODE/KSTORE 部署配置，可直接修改值、删除或新增变量，启动升级时按下方内容写回（清空值或删除该行 = 升级后不再注入该变量）。
        </p>
        <div v-if="persistLoading" class="loading-bar">
          <span class="spinner">⏳</span> 正在读取原主文件头并解析注入配置...
        </div>
        <template v-else>
          <div v-if="persistError" class="persist-error">
            ⚠️ 原主文件头读取失败：{{ persistError }}（未手动配置时，启动升级会自动重试提取）
          </div>
          <div v-else-if="persistRows.length === 0" class="persist-empty">
            原文件头未解析到 KMODE/KSTORE 注入（服务环境变量型部署或未启用）；公钥仍会写入新版本文件头，下方可按需手动添加变量。
          </div>
          <div v-else class="persist-list" data-ai-id="ai-update-persist-list">
            <div
              v-for="(row, idx) in persistRows"
              :key="row.key"
              class="persist-row"
              :data-ai-item="idx + 1"
              :data-ai-label="row.key"
            >
              <span class="persist-key" :title="row.key">{{ row.key }}</span>
              <input
                v-model="row.value"
                type="text"
                class="persist-value"
                :class="{ invalid: row.key === 'KSTORE_KEY' && row.value.trim() !== '' && !isValidKstoreKey(row.value.trim()) }"
                data-ai-id="ai-update-persist-value"
                :placeholder="row.key === 'KSTORE_KEY' ? '64 位 hex 或解码后 32 字节的 base64' : '变量值'"
                :disabled="sameVersion"
              />
              <button type="button" class="persist-del" data-ai-id="ai-update-persist-row-del" title="删除该变量（升级后不再注入）" :disabled="sameVersion" @click="removePersistRow(idx)">🗑</button>
            </div>
          </div>
          <p v-if="invalidKstoreKeyRow" class="persist-warn">
            ⚠️ KSTORE_KEY 格式非法（需 64 位 hex 或解码后恰 32 字节的 base64），修正前无法启动升级。
          </p>
        </template>
        <div class="persist-add-row">
          <select v-model="newPersistKey" class="persist-add-key" data-ai-id="ai-update-persist-add-key" :disabled="sameVersion || availablePersistKeys.length === 0">
            <option value="" disabled>选择变量名...</option>
            <option v-for="k in availablePersistKeys" :key="k" :value="k">{{ k }}</option>
          </select>
          <input v-model="newPersistValue" type="text" class="persist-add-value" data-ai-id="ai-update-persist-add-value" placeholder="变量值（必填）" :disabled="sameVersion" @keyup.enter="addPersistRow" />
          <button type="button" class="persist-add-btn" data-ai-id="ai-update-persist-add" :disabled="sameVersion || !newPersistKey || !newPersistValue.trim()" @click="addPersistRow">➕ 添加</button>
          <button type="button" class="persist-reread" data-ai-id="ai-update-persist-reread" :disabled="sameVersion || persistLoading" @click="refreshPersistEntries">🔄 重新解析</button>
        </div>
      </div>

      <hr class="panel-divider" />

      <!-- ⚠️ 精简注意事项（原「自动化热编译与推送原理」板块已移除，确保弹窗一页显示） -->
      <div class="info-section compact" :class="upgradeMode === 'managed' ? 'bg-info-capsule' : 'bg-danger-capsule'">
        <p class="risk-line">{{ upgradeNotice }}</p>
      </div>

    </div>

    <div v-if="showFilePicker" class="picker-overlay" @click.self="showFilePicker = false">
      <div class="picker-container">
        <div class="picker-header">
          <h5>📁 远程核心资产文件浏览器</h5>
          <button class="picker-close" data-ai-id="ai-update-picker-close" @click="showFilePicker = false">✕</button>
        </div>
        
        <div class="picker-path-bar">
          <button 
            class="picker-back-btn" data-ai-id="ai-update-picker-back" 
            :disabled="pickerPathHistory.length === 0" 
            @click="handlePickerBack"
          >
            ⬅️ 返回上级
          </button>
          <span class="path-text">当前位置：<code>{{ pickerPath }}</code></span>
        </div>

        <div class="picker-body">
          <div v-if="isPickerLoading" class="picker-loading">
            ⏳ 正在实时遍历服务器资产文件流...
          </div>
          <div v-else-if="pickerFiles.length === 0" class="picker-empty">
            🫙 这是一个空文件夹
          </div>
          <div v-else class="picker-list">
            <div 
              v-for="file in pickerFiles" 
              :key="file.name"
              class="picker-item"
              :class="{ 'non-compliant': !isDirectory(file) && !isFileCompliantWithTrack(file.name) }"
              @click="handlePickerItemClick(file)"
            >
              <span class="file-icon">{{ isDirectory(file) ? '📁' : '📄' }}</span>
              <span class="file-name">{{ file.name }}</span>
              
              <span v-if="isDirectory(file)" class="dir-hint">进入</span>
              <span v-else-if="!isFileCompliantWithTrack(file.name)" class="forbidden-hint">不符约束</span>
              <span v-else class="select-hint">选中</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </DialogModal>
</template>

<style scoped>
.update-panel-container { display: flex; flex-direction: column; gap: 12px; color: var(--text); width: 740px; max-width: 100%; }
.form-row { display: flex; flex-wrap: wrap; gap: 16px; width: 100%; margin-top: 12px; }
/* 📱 窄屏：并排放不下时主文件组/依赖组各自独占一行 */
.form-row > * { min-width: 240px; }
@media (max-width: 768px) {
  .form-row > * { min-width: 100%; }
}
.flex-1 { flex: 1; }

.input-group { display: flex; width: 100%; gap: 0; align-items: stretch; margin-top: 4px; }
.custom-select-grouped, .custom-input-grouped { flex: 1; padding: 10px 12px; border-radius: 8px 0 0 8px; border: 1.5px solid var(--border-strong); border-right: none; background: var(--btn-bg); color: var(--text); font-size: 0.9rem; outline: none; }
.custom-select-grouped:focus, .custom-input-grouped:focus { border-color: var(--primary); }
.file-browse-btn { padding: 0 14px; background: var(--surface-3); border: 1.5px solid var(--border-strong); border-radius: 0 8px 8px 0; cursor: pointer; font-size: 0.82rem; font-weight: 600; color: var(--text-soft); transition: all 0.15s; white-space: nowrap; }
.file-browse-btn:hover { background: var(--surface-2); color: var(--text); border-color: var(--muted); }

.info-section { padding: 12px 14px; border-radius: 12px; border: 1px solid var(--border); font-size: 0.88rem; line-height: 1.6; color: var(--text-soft); }
.bg-danger-capsule { background-color: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.35); color: #fca5a5; }
.bg-info-capsule { background-color: var(--chip-online-bg); border-color: var(--chip-online-border); color: var(--chip-online-text); }
.bg-danger-capsule code { font-family: monospace; opacity: .85; }
/* ⚠️ 精简注意事项：单段排版，随 DialogModal 大窗一页显示 */
.info-section.compact { padding: 10px 14px; }
.risk-line { margin: 0; }
.panel-divider { border: 0; border-top: 1px dashed var(--border-strong); margin: 4px 0; }
.audit-section { padding: 4px 2px; font-size: 0.85rem; }
/* 🎯 合并行：探测状态/轨道徽章 + 版本对齐（当前 ➜ 目标）；同版本锁定时整行呈绿色已对齐态 */
.audit-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 14px; border-radius: 10px; border: 1px dashed var(--border-strong); background: var(--surface-2); color: var(--text-soft); }
.audit-row.locked { border-style: solid; background: var(--chip-online-bg); border-color: var(--chip-online-border); color: var(--chip-online-text); }
.loading-bar { color: var(--primary); font-weight: 500; display: flex; align-items: center; gap: 8px; }
.spinner { display: inline-block; animation: rotateSpinner 2s linear infinite; }
@keyframes rotateSpinner { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.error-banner { background: var(--chip-error-bg); border: 1px solid var(--chip-error-border); color: var(--chip-error-text); padding: 8px 12px; border-radius: 8px; font-weight: 500; }
.badge-type { padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; font-weight: 700; color: white; text-transform: uppercase; }
.badge-type.nodejs { background: #0284c7; }
.badge-type.python { background: #059669; }
.badge-type.go { background: #7c3aed; }
.badge-type.java { background: #b45309; }
.badge-type.unknown { background: #64748b; }
.v-arrow { opacity: .6; flex-shrink: 0; }
.v-chip { padding: 3px 10px; border-radius: 999px; font-weight: 600; font-size: 0.8rem; font-family: monospace; border: 1px solid transparent; }
.v-chip.v-current { background: var(--surface-3); color: var(--text-soft); }
.v-chip.v-target { background: var(--chip-syncing-bg); color: var(--chip-syncing-text); border-color: var(--chip-syncing-border); }
.v-chip.v-mode { background: var(--surface-3); color: var(--text-soft); }
.v-chip.v-mode.managed { background: var(--chip-online-bg); color: var(--chip-online-text); border-color: var(--chip-online-border); }
.v-chip.v-mode.alone { background: var(--chip-syncing-bg); color: var(--chip-syncing-text); border-color: var(--chip-syncing-border); }
.v-note { font-size: 0.75rem; color: var(--muted); }
/* 📡 节点名小签：超长截断，不挤占版本 chips */
.v-note.node-name { font-family: monospace; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 已锁定态：整行纳入绿色对齐语义，标签统一继承绿色 */
.audit-row.locked .v-chip { background: transparent; color: inherit; border-color: var(--chip-online-border); }
.audit-row.locked .v-note { color: inherit; opacity: .85; }

/* 🚫 同版本锁定：覆盖区整段禁用（disabled 控件自会失活，此处兜底 dim + 忽略鼠标） */
.custom-file-zone.locked { opacity: .6; pointer-events: none; }

/* 自定义底栏确认钮禁用态（全局按钮系统未定义 primary:disabled，此处补齐） */
.btn.primary:disabled, .btn.primary:disabled:hover { opacity: .55; cursor: not-allowed; transform: none; background: var(--primary); }
.custom-file-zone h4 { font-size: 0.95rem; font-weight: 600; margin-bottom: 8px; color: var(--text); }
.form-group label { font-size: 0.88rem; font-weight: 500; color: var(--text-soft); margin-bottom: 6px; display: block; }
.custom-select, .custom-input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1.5px solid var(--border-strong); background: var(--btn-bg); color: var(--text); font-size: 0.9rem; outline: none; transition: border-color 0.2s; margin-top: 4px; }
.custom-select:focus, .custom-input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1); }
.input-hint { font-size: 0.75rem; color: var(--muted); margin-top: 6px; font-style: italic; }
.readonly-style { background-color: var(--surface-2); cursor: not-allowed; border-style: dashed; }

/* 🔑 节点现有环境变量（KMODE/KSTORE）编辑区：解析原文件头 → 可编辑 → 升级写回 */
.persist-zone { padding: 12px 14px; border-radius: 12px; border: 1px dashed var(--border-strong); background: var(--surface-2); }
.persist-zone.locked { opacity: .6; pointer-events: none; }
.persist-zone h4 { font-size: 0.95rem; font-weight: 600; margin-bottom: 6px; color: var(--text); }
.persist-hint { font-size: 0.75rem; color: var(--muted); margin: 0 0 10px; line-height: 1.5; }
.persist-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
.persist-row { display: flex; align-items: center; gap: 8px; }
.persist-key { flex: 0 0 96px; padding: 6px 8px; border-radius: 6px; background: var(--surface-3); border: 1px solid var(--border); font-family: monospace; font-size: 0.78rem; font-weight: 700; color: var(--text-soft); text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.persist-value { flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; border: 1.5px solid var(--border-strong); background: var(--btn-bg); color: var(--text); font-size: 0.85rem; font-family: monospace; outline: none; transition: border-color 0.2s; }
.persist-value:focus { border-color: var(--primary); }
.persist-value.invalid { border-color: var(--danger); }
.persist-del { flex-shrink: 0; width: 32px; height: 32px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--surface-3); cursor: pointer; font-size: 0.85rem; color: var(--text-soft); transition: all 0.15s; }
.persist-del:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); background: rgba(239, 68, 68, 0.1); }
.persist-empty { font-size: 0.8rem; color: var(--muted); padding: 8px 0; margin-bottom: 6px; }
.persist-error { font-size: 0.8rem; color: var(--chip-error-text); background: var(--chip-error-bg); border: 1px solid var(--chip-error-border); border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; }
.persist-warn { font-size: 0.78rem; color: var(--chip-error-text); margin: 6px 0 0; }
.persist-add-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.persist-add-key { width: 150px; padding: 7px 8px; border-radius: 6px; border: 1.5px solid var(--border-strong); background: var(--btn-bg); color: var(--text); font-size: 0.82rem; font-family: monospace; outline: none; }
.persist-add-key:focus { border-color: var(--primary); }
.persist-add-value { flex: 1; min-width: 140px; padding: 7px 10px; border-radius: 6px; border: 1.5px solid var(--border-strong); background: var(--btn-bg); color: var(--text); font-size: 0.85rem; font-family: monospace; outline: none; }
.persist-add-value:focus { border-color: var(--primary); }
.persist-add-btn, .persist-reread { padding: 7px 12px; border-radius: 6px; border: 1.5px solid var(--border-strong); background: var(--surface-3); font-size: 0.8rem; font-weight: 600; color: var(--text-soft); cursor: pointer; transition: all 0.15s; white-space: nowrap; }
.persist-add-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); }
.persist-reread:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.persist-add-btn:disabled, .persist-reread:disabled { opacity: .45; cursor: not-allowed; }

/* 📱 窄屏（≤768）：新增行换行堆叠；变量行保持单行（chip 定宽 + 输入 min-width:0 收缩） */
@media (max-width: 768px) {
  .persist-add-key { width: 100%; }
  .persist-add-value { min-width: 100%; order: 3; }
  .persist-add-btn, .persist-reread { flex: 1; }
}

/* 远程资产浏览器浮层 */
.picker-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.4); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: var(--z-dialog); }
.picker-container { background: var(--card); border-radius: 16px; padding: 20px; /* 📱 min() 防手机溢出（原固定 500px） */ width: min(500px, calc(100vw - 32px)); max-height: 75vh; max-height: 75dvh; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25); display: flex; flex-direction: column; gap: 14px; border: 1px solid var(--border); }
.picker-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
.picker-header h5 { font-size: 1.05rem; font-weight: 600; color: var(--text); }
.picker-close { border: none; background: transparent; font-size: 1.2rem; cursor: pointer; color: var(--muted); transition: color 0.15s; }
.picker-close:hover { color: var(--danger); }
.picker-path-bar { display: flex; align-items: center; gap: 10px; background: var(--surface-2); padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border); }
.picker-back-btn { padding: 4px 8px; background: var(--btn-bg); border: 1px solid var(--border-strong); border-radius: 6px; font-size: 0.78rem; font-weight: 600; color: var(--text-soft); cursor: pointer; transition: all 0.15s; }
.picker-back-btn:hover:not(:disabled) { background: var(--surface-3); color: var(--text); border-color: var(--muted); }
.picker-back-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.path-text { font-size: 0.82rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-body { flex: 1; overflow: hidden; min-height: 260px; display: flex; flex-direction: column; }
.picker-loading, .picker-empty { padding: 40px 0; text-align: center; font-size: 0.88rem; color: var(--muted); }
.picker-list { overflow-y: auto; border: 1px solid var(--border); border-radius: 10px; flex: 1; }
.picker-item { display: flex; align-items: center; padding: 10px 14px; cursor: pointer; font-size: 0.88rem; border-bottom: 1px solid var(--border); transition: all 0.15s; color: var(--text-soft); }
.picker-item:last-child { border-bottom: none; }
.picker-item:hover { background: var(--hover-bg); color: var(--text); }
.file-icon { font-size: 1.1rem; margin-right: 10px; flex-shrink: 0; }
.file-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: monospace; }
.dir-hint, .select-hint { font-size: 0.72rem; padding: 2px 6px; background: var(--surface-3); color: var(--muted); border-radius: 4px; font-weight: 500; }
.picker-item:hover .select-hint { background: var(--primary); color: white; }
.picker-item:hover .dir-hint { background: var(--surface-2); color: var(--text); }

.picker-item.non-compliant { opacity: 0.45; }
.forbidden-hint { font-size: 0.72rem; padding: 2px 6px; background: var(--chip-offline-bg); color: var(--chip-offline-text); border-radius: 4px; font-weight: 500; }
</style>