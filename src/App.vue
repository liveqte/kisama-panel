<script setup lang="ts">
//动态导入依赖
import { reactive, defineAsyncComponent } from 'vue';
import { ref , computed, watch, onMounted, onUnmounted, provide } from 'vue';
import { useNodes } from './composables/useNodes';
// 1. 引入守护进程
import { taskDaemon } from './lib/task-daemon';
import type { AgentNode,NodeFormData} from './types'
import NodeForm from './components/NodeForm.vue';
import NodeList from './components/NodeList.vue';
import NodePreview from './components/NodePreview.vue';
import { hoveredNode } from './composables/usePreview';
import Setting from './components/Setting.vue';
import NodeFilterSort from './components/NodeFilterSort.vue';
//---------------------更新相关----------------------------------------
// 💡 ✨ 1. 引入刚才编写好的全自动热升级高可用核心库
import { executeAgentUpdate } from './lib/update';
import type { PersistEnvEntry } from './lib/agent-source';
import { pickProxyTunnelFor, createClientForNode, effectiveNodeDomain } from './lib/agent-client';
import { sanitizeKeyInput } from './lib/key-normalize';
import UpdateModal from './components/UpdateModal.vue'; // 💡 引入新组件
import { loadWebDavConfig } from './lib/webdav'; // ☁️ WebDAV 登录态读取
import { webdavLinkStatus, webdavLinkMessage, reportWebDavLink } from './lib/webdav-status'; // ☁️ 云端链路健康状态
import { buildFullBackupBundle, applyFullBackupBundle, runConfigSync } from './lib/configsync'; // ☁️ 配置云同步引擎
import { scheduleConfigSync } from './lib/config-sync-scheduler'; // ☁️ 变更即触发：配置写入点数秒内上云
import { injectCustomStyle, injectCustomScript } from './lib/runtime-inject'; // 🎨 自定义样式/脚本注入器
import { THEME_KEY, resolveThemeDark, isNightTime, isThemeMode } from './lib/theme'; // 🌓 主题档位（浅/深/自动）
import type { ThemeMode } from './lib/theme';
import DialogModal from './components/DialogModal.vue';
import { useConfirm, resolveConfirm } from './composables/useConfirm';
const { confirmState, confirmDialog } = useConfirm();
import { version as panelVersion } from '../package.json'; // 🏷️ 面板版本号（与 package.json 保持同步）

// 🤖 AI 助手（悬浮智能体：眼=registry/snapshot，手=executor，脑=llm）
// 💡 defineAsyncComponent：整条 lib/ai 依赖链（executor/llm/registry/snapshot）随包拆分，
//    不再打进首屏主 chunk（与下方其余弹窗组件同款治理）
const AiAssistant = defineAsyncComponent(() => import('./components/AiAssistant.vue'));
import { registerAiBridge } from './lib/ai/bridge';

// 💡 ✨【接入全新全局组合式通知中心】
import { useToast } from './composables/useToast';
const { toastState, showToast } = useToast();

// 🔔 通知中心：公告 + toast 历史
import NotificationCenter from './components/NotificationCenter.vue';
import RecycleBin from './components/RecycleBin.vue';

// 💡 ✨ 2. 新增：记录当前正在执行后台更新的节点 ID 集合（用于防止用户高频连击）
const updatingNodeIds = ref<Set<string>>(new Set());
provide('updatingNodeIds', updatingNodeIds);
const showUpdateModal = ref(false);                   // 💡 控制升级确认弹窗的显隐
const targetUpdateNode = ref<AgentNode | null>(null);
// 💡 ✨ 3. 新增：全自动后台热升级异步流控函数
// 💡 ✨ 第 1 步：用户在表格中点击 ⬆️ 时触发的入口
const handleUpdateAgent = async (nodeId: string) => {
  const node = nodes.value.find(n => n.id === nodeId);
  if (!node) return;

  if (updatingNodeIds.value.has(nodeId)) {
    showToast(`⏳ 节点 [${node.name}] 正在执行后台热升级，请勿重复触发`, 'info');
    return;
  }

  // 🎯 斩断原先恶心的 confirm 阻塞，直接将节点送入精细化弹窗上下文并开灯显现
  targetUpdateNode.value = node;
  showUpdateModal.value = true;
};

// 💡 ✨ 第 2 步：用户在高级弹窗里看完原理风险、选完文件，点击“锁定目标并启动升级”后真正执行的异步流
// src/App.vue
const handleExecuteUpdatePayload = async (payload: { agentType: string; primaryFile: string; secondaryFile?: string; persistEntries?: PersistEnvEntry[] }) => {
  if (!targetUpdateNode.value) return;
  const node = targetUpdateNode.value;
  const nodeId = node.id;

  updatingNodeIds.value.add(nodeId);
  showToast(`🔄 开始建立与 [${node.name}] 的专属分发管道...`, 'info');

  try {
    const client = createClientForNode(node, globalConfig.value, { timeout: 60000 });

    // 💡 ✨【同步对齐修改点】：把 payload（含用户精选的子目录路径）原封不动投送给执行器
    await executeAgentUpdate(client, globalConfig.value, payload, (status, progressPayload) => {
      if (progressPayload) {
        showToast(`⏳ [${node.name}]: ${status} (${progressPayload.progress}%)`, 'info');
      } else {
        showToast(`⏳ [${node.name}]: ${status}`, 'info');
      }
    });

    showToast(`🎉 成功：[${node.name}] 代理端架构热更新对齐成功！`, 'success');
    // 💡 热更新只涉及一个节点：仅刷新该节点，避免为一个版本号全量同步所有节点
    syncNodeBaseInfo(nodeId).catch(() => {});

  } catch (err: any) {
    showToast(`❌ [${node.name}] 在线热升级失败: ${err.message || err}`, 'error');
  } finally {
    updatingNodeIds.value.delete(nodeId);
    targetUpdateNode.value = null;
  }
};
//---------------------更新相关----------------------------------------
const Terminal = defineAsyncComponent(() => import('./components/Terminal.vue'));
const FileManager = defineAsyncComponent(() => import('./components/FileManager.vue'));
const TaskManager = defineAsyncComponent(() => import('./components/TaskManager.vue'));
const AiPrompt = defineAsyncComponent(() => import('./components/AiPrompt.vue'));
const ArgoTunnel = defineAsyncComponent(() => import('./components/ArgoTunnel.vue'));
const AgentDownload = defineAsyncComponent(() => import('./components/AgentDownload.vue'));
const Terminal2 = defineAsyncComponent(() => import('./components/Terminal2.vue'));
const WebDavLogin = defineAsyncComponent(() => import('./components/WebDavLogin.vue')); // ☁️ 云同步登录弹窗
const GlobalTaskCenter = defineAsyncComponent(() => import('./components/GlobalTaskCenter.vue')); // 🗂️ 全局任务中心（节点任务聚合管理，不绑定单节点）

const terminalWsUrl = ref('');

const {
  nodes, loading, onlineCount,
  addNode, updateNode, syncAllNodes, syncNodeBaseInfo, syncOfflineNodes,
  importConfig,
  globalConfig, saveGlobalConfig,
  statusBoardEffectiveUrl
} = useNodes();



const showForm = ref(false);
const showAddMenu = ref(false);
const addMenuRef = ref<HTMLElement | null>(null);
const closeAddMenuOnOutsideClick = (event: MouseEvent) => {
  if (showAddMenu.value && addMenuRef.value && !addMenuRef.value.contains(event.target as Node)) {
    showAddMenu.value = false;
  }
};
const closeAddMenuOnEscape = (event: KeyboardEvent) => {
  if (event.key === 'Escape') showAddMenu.value = false;
};
const showGlobalSettings = ref(false);
const showAgentDownload = ref(false);
// 🗂️ 全局任务中心：面板级聚合视图，不绑定单节点，走简单 ref 开关（不进 panels 注册表）
const showGlobalTaskCenter = ref(false);
// 从任务中心跳转到单节点任务管理：先关聚合弹窗再开节点弹窗，避免两层 --z-modal-base 弹窗叠加
const openNodeTasksFromCenter = (nodeId: string) => {
  showGlobalTaskCenter.value = false;
  openTaskManager(nodeId);
};

// ☁️ WebDAV 云同步登录入口状态
const showWebDavLogin = ref(false);
// 登录态用 ref 而非直接 computed，保证弹窗内保存/退出后按钮文字即时切换
const webDavLoggedIn = ref(false);
const refreshWebDavLoginState = () => {
  webDavLoggedIn.value = !!loadWebDavConfig();
  // 退出登录时同步清空链路状态，避免残留上一次会话的失联提示
  if (!webDavLoggedIn.value) reportWebDavLink('unknown');
};

/**
 * ☁️ 登录成功后的首次云端同步：直接委托给 configsync 引擎，
 * 由引擎自动识别三种局面（远端缺失推送 / 本地缺失拉取 / 双方分域合并）
 */
const handleInitialCloudSync = async () => {
  await runConfigSync({ notify: (message, type) => showToast(message, type ?? 'info') });
};

// 🌓 主题档位：浅色 / 深色 / 自动（白天浅色，18:00–06:00 深色），data-theme 属性仍是唯一事实源
const themeMode = ref<ThemeMode>('light');
const isDarkTheme = ref(false);
const applyTheme = (dark: boolean) => {
  isDarkTheme.value = dark;
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
};
const setThemeMode = (mode: ThemeMode) => {
  themeMode.value = mode;
  localStorage.setItem(THEME_KEY, mode);
  applyTheme(resolveThemeDark(mode));
};
const cycleTheme = () => {
  const order: ThemeMode[] = ['light', 'dark', 'auto'];
  setThemeMode(order[(order.indexOf(themeMode.value) + 1) % order.length]);
  // ☁️ 主题是用户配置意图（kisama_theme 进同步包）→ 数秒内漫游到其他设备；
  // initTheme 每次启动都会写该键，故触发只挂在此处而非 setThemeMode
  scheduleConfigSync('theme-changed');
};
const themeBtnTitle = computed(() => {
  if (themeMode.value === 'auto') return `自动模式（白天浅色 / 18:00–06:00 深色，当前${isDarkTheme.value ? '深' : '浅'}色），点击切换到浅色`;
  if (themeMode.value === 'dark') return '深色模式，点击切换到自动';
  return '浅色模式，点击切换到深色';
});
const initTheme = () => {
  const saved = localStorage.getItem(THEME_KEY);
  setThemeMode(isThemeMode(saved) ? saved : 'auto');
};

// 🎨 自定义样式/脚本注入器已平移至 src/lib/runtime-inject.ts，供设置保存、导入恢复、云同步应用三处共用
// 保存全局设置
const handleSaveGlobalSettings = (payload: { config: any; customStyle: string; customScript: string }) => {
  // 1. 保存密钥到 useNodes 模块中
  saveGlobalConfig(payload.config);
  
  // 2. 持久化自定义 CSS 样式并即时热应用
  localStorage.setItem('kisama_custom_style', payload.customStyle);
  injectCustomStyle(payload.customStyle);
  
  // 3. ✨【必须要加的】持久化自定义 JS/HTML 脚本
  localStorage.setItem('kisama_custom_script', payload.customScript);
  
  // 如果你在 App.vue 里写了 injectCustomScript 运行器，记得在这里调用它
  if (typeof injectCustomScript === 'function') {
    injectCustomScript(payload.customScript);
  }

  // ☁️ 设置保存一次覆盖 proxy/statusPage/密钥/样式/脚本五个键 → 数秒内上云
  scheduleConfigSync('global-settings');
  showToast('设置与美化代码已保存生效', 'success');
};

const editNode = ref<NodeFormData | null>(null);
const openAddNode = () => {
  showAddMenu.value = false;
  editNode.value = null;
  showForm.value = true;
};

// 🔥 修复 2️⃣：添加参数 + 传递给 addNode
const handleAddSubmit = async (data: NodeFormData) => {
  showForm.value = false;
  try {
    const cleanDomain = data.domain.trim().replace(/\/+$/, '');
    await addNode(
      data.name,
      cleanDomain,
      sanitizeKeyInput(data.eciesPrivateKey, 'ecies'),
      sanitizeKeyInput(data.ecdsaPrivateKey, 'ecdsa'),
      data.incognitoMode,
      data.relayMode
    );
    showToast('节点添加成功', 'success');
  } catch (err: any) {
    showToast(err.message || '添加失败', 'error');
  }
};

// 🔥 修复 4️⃣：赋值时包含 ecdsaPrivateKey
const handleEdit = (id: string) => {
  const node = nodes.value.find(n => n.id === id);
  if (node) {
    // ✅ 极致灵活：把 node 里的所有属性摊开，通过 as 告诉 TS 把它当成 NodeFormData 对对待
    editNode.value = { ...node } as NodeFormData;
    showForm.value = true;
  }
};

// src/App.vue 内部修改
const handleEditSubmit = async (data: NodeFormData) => {
  if (!editNode.value || !editNode.value.id) return;
  try {
    const cleanDomain = data.domain.trim().replace(/\/+$/, '');
    const originalDomain = editNode.value.domain?.trim().replace(/\/+$/, '') || '';
    
    // 💡 智能查核：对比清洗后的新旧域名是否发生改变
    const isDomainChanged = cleanDomain !== originalDomain;

updateNode(editNode.value.id, {
      ...data,
      domain: cleanDomain,
      // 允许空字符串，仅当为 null/undefined 时才回退；并净化多余的换行符，防止破坏密钥格式
      eciesPrivateKey: sanitizeKeyInput(data.eciesPrivateKey ?? '', 'ecies'),
      ecdsaPrivateKey: sanitizeKeyInput(data.ecdsaPrivateKey ?? '', 'ecdsa'),

      // 🎯 域名变更仅作废 shz 动态解析地址（换域名后旧隧道地址必然失效，下轮同步重新解析）；
      //    创建时间保持不变 —— 修改节点统一只写 updatedAt 修改时间（updateNode 内置），不再把创建时间当作修改时间用
      ...(isDomainChanged ? { resolvedUrl: undefined } : {})
    });
    
    showToast('节点已更新', 'success');
    showForm.value = false;
    editNode.value = null;
  } catch (err: any) {
    showToast(err.message || '更新失败', 'error');
  }
};

// ---- ☁️ 全量备份包构建 / 应用已平移至 src/lib/configsync.ts ----
// （导出、导入、云端首次同步三方共用同一数据结构，见 configsync.ts 顶部注解）

const handleExport = () => {
  const data = JSON.stringify(buildFullBackupBundle(), null, 2); // 格式化缩进，方便肉眼排查
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // 改名明确提示这是全量配置备份
  a.download = `kisama-panel-full-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('🎉 控制面板全量配置(含通用设置、样式与脚本)已导出', 'success');
};
const handleImport = (e: Event) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const rawText = reader.result as string;
      const json = JSON.parse(rawText);
      
      // 💡 ✨【智能路由识别】：判断是新版的“全量备份复合包”，还是旧版的“纯节点资产包”
      if (json && json.dataType === "kisama_full_backup" && json.globalSettings) {
        // 🟢 场景 A：全量导入与即时热加载
        applyFullBackupBundle(json);

        showToast(`✓ 全量恢复成功: 资产包已还原，美化与注入脚本已实时热应用！`, 'success');
        
        // ⚡ 强约束提示：由于 Setting 设置弹窗打开时会读取 LocalStorage 状态，
        // 提示用户刷新可以确保 Setting 面板里的开关完全对齐刚导入的最新的状态数据。
        setTimeout(async () => {
          if (await confirmDialog({ title: '导入成功', message: '控制面板全量配置已导入成功，建议刷新页面以彻底刷新表单状态，是否立即刷新？' })) {
            window.location.reload();
          }
        }, 800);

      } else {
        // 🟡 场景 B：完美向下兼容老版本的纯节点名单 JSON
        const result = importConfig(rawText);
        showToast(`✓ 资产导入成功: ${result.success} 新增, ${result.skipped} 更新`, 'success');
      }
    } catch (err: any) {
      showToast(err.message || '导入失败，请检查文件格式是否损坏', 'error');
    }
  };
  reader.readAsText(file);
  (e.target as HTMLInputElement).value = '';
};

// ---- 🛰️ Hub 订阅一次性导入：拉 kisama-hub 的 /sub?format=json（面板纯节点资产包同构）复用 importConfig 落库 ----
// hub 导出 nodes 仅含 id/name/domain（密钥缺省走全局配置兜底），无密钥节点可后续在编辑表单补填。
const showHubImport = ref(false);
const hubImportUrl = ref('');
const hubImporting = ref(false);
const openHubImport = () => {
  showAddMenu.value = false;
  showHubImport.value = true;
};
const handleHubImport = async () => {
  const base = hubImportUrl.value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/i.test(base)) {
    showToast('请输入以 http:// 或 https:// 开头的 hub 地址', 'error');
    return;
  }
  hubImporting.value = true;
  try {
    const res = await fetch(`${base}/sub?format=json`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`hub 订阅拉取失败（HTTP ${res.status}）：确认地址是 kisama-hub 且服务可达`);
    const text = await res.text();
    const result = importConfig(text);
    if (result.success === 0 && result.skipped === 0) {
      throw new Error('订阅内容为空：hub 上没有已注册节点');
    }
    showToast(`✓ Hub 订阅导入成功: ${result.success} 新增, ${result.skipped} 更新`, 'success');
    showHubImport.value = false;
  } catch (err: any) {
    // 浏览器跨域拦截（hub 未带 Access-Control-Allow-Origin，0.1.0 hub 即如此）与网络不可达
    // 同样表现为 TypeError: Failed to fetch——给出可操作的替代路径，不裸抛原始错误
    const isNetFail = err instanceof TypeError || /failed to fetch/i.test(String(err?.message || ''));
    showToast(isNetFail
      ? '❌ 无法读取 hub 订阅：浏览器跨域拦截（hub 未开启 CORS）或 hub 不可达。替代：浏览器打开 hub地址/sub?format=json 另存为 .json，用「📥 导入」导入；或 hub 侧开启 CORS 后重试'
      : (err.message || 'Hub 订阅导入失败'), 'error');
  } finally {
    hubImporting.value = false;
  }
};
const handleSyncAll = async () => {
  try {
    const result = await syncAllNodes();
    showToast(`同步完成: ${result.success}/${result.total} 成功`, 'success');
  } catch {
    showToast('部分节点同步失败', 'error');
  }
};
// 📴 只刷新离线主机：仅重探已判定离线的节点；一轮扫空时明确提示无需刷新
const handleSyncOffline = async () => {
  try {
    const result = await syncOfflineNodes();
    if (result.total === 0) {
      showToast('当前没有离线节点，无需刷新', 'info');
      return;
    }
    showToast(`离线节点同步完成: ${result.success}/${result.total} 成功`, 'success');
  } catch {
    showToast('部分离线节点同步失败', 'error');
  }
};
// ===== 弹窗开窗注册表：6 组 show/selected ref 与 6 个开窗工厂收敛为一张表 =====
type PanelName = 'terminal' | 'terminal2' | 'fileManager' | 'taskManager' | 'aiPrompt' | 'argoTunnel';
const panels = reactive<Record<PanelName, { visible: boolean; node: AgentNode | null }>>({
  terminal: { visible: false, node: null },
  terminal2: { visible: false, node: null },
  fileManager: { visible: false, node: null },
  taskManager: { visible: false, node: null },
  aiPrompt: { visible: false, node: null },
  argoTunnel: { visible: false, node: null },
});

function openPanel(name: PanelName, nodeId: string, prepare?: (node: AgentNode) => AgentNode | void) {
  const node = nodes.value.find(n => n.id === nodeId);
  if (!node) return;
  const resolved = prepare?.(node) || node;
  // terminal2 持有节点副本（终端内部会改写自身状态，避免污染列表数据）
  panels[name].node = name === 'terminal2' ? { ...resolved } : resolved;
  panels[name].visible = true;
}

// 关窗即清空选中节点 → v-if 真卸载，修复弹窗组件常驻内存（TaskManager 快照 Map 只增不减）
(Object.keys(panels) as PanelName[]).forEach(name => {
  watch(() => panels[name].visible, (v) => {
    if (!v) panels[name].node = null;
  });
});

const openTerminal = (nodeId: string) => openPanel('terminal', nodeId);
const openTerminal2 = (nodeId: string) => openPanel('terminal2', nodeId, (node) => {
  terminalWsUrl.value = getTerminalWsUrl(node);
  showToast(`🚀 打开全能终端: ${node.name}`, 'info');
});
const openFileManager = (nodeId: string) => openPanel('fileManager', nodeId);
const openTaskManager = (nodeId: string) => openPanel('taskManager', nodeId);
const openAiPrompt = (nodeId: string) => openPanel('aiPrompt', nodeId);
const openArgoTunnel = (nodeId: string) => openPanel('argoTunnel', nodeId);
const closePanel = (name: PanelName) => { panels[name].visible = false; panels[name].node = null; };

// 🤖 AI 助手开窗桥：executor 通过 bridge 打开各弹窗（tab 切换由执行器点击对应 data-ai-id 锚点完成）
const AI_PANEL_OPENERS: Record<string, (nodeId: string) => void> = {
  terminal: openTerminal,
  terminal2: openTerminal2,
  fileManager: openFileManager,
  taskManager: openTaskManager,
  aiPrompt: openAiPrompt,
  argoTunnel: openArgoTunnel,
};
registerAiBridge({
  openNodeForm: () => { editNode.value = null; showForm.value = true; },
  openSettings: () => { showGlobalSettings.value = true; },
  openNodePanel: (panel, nodeNameOrId) => {
    const node = nodes.value.find(n => n.name === nodeNameOrId || n.id === nodeNameOrId);
    if (!node) return false;
    const opener = AI_PANEL_OPENERS[panel];
    if (!opener) return false;
    opener(node.id);
    return true;
  },
  openAgentDownload: () => { showAgentDownload.value = true; },
  setTheme: (mode) => setThemeMode(mode),
});
//任务守护
// 💡 主题自动档 60s 轮询的句柄：卸载时清理，防 HMR/容器化场景下定时器累积
let themeAutoTimer: number | null = null;
onMounted(() => {
  initTheme();
  document.addEventListener('click', closeAddMenuOnOutsideClick);
  document.addEventListener('keydown', closeAddMenuOnEscape);
  // 自动档时钟驱动：每分钟核对一次夜间时段，页面开着跨过 18:00/06:00 边界时自动换肤
  themeAutoTimer = window.setInterval(() => {
    if (themeMode.value === 'auto') applyTheme(isNightTime());
  }, 60_000);
  taskDaemon.start();
  refreshWebDavLoginState();
  
  // 应用初始化时，自动读取本地历史样式代码并注入 DOM
  const savedStyle = localStorage.getItem('kisama_custom_style');
  if (savedStyle) {
    injectCustomStyle(savedStyle);
  }
  const savedScript = localStorage.getItem('kisama_custom_script');
  if (savedScript) injectCustomScript(savedScript);
});

onUnmounted(() => {
  document.removeEventListener('click', closeAddMenuOnOutsideClick);
  document.removeEventListener('keydown', closeAddMenuOnEscape);
  // 可选：应用卸载时停止（单页面应用通常不需要，但写上更严谨）
  taskDaemon.stop();
  if (themeAutoTimer) { clearInterval(themeAutoTimer); themeAutoTimer = null; }
});
// 生成随机 8 位字母数字字符串
const generateRandomPath = () => Math.random().toString(36).substring(2, 10);

// 获取最终的 WebSocket URL
const getTerminalWsUrl = (node: AgentNode) => {
  // 🔄 shz 动态域名节点：实际连接走解析出的隧道地址（resolvedUrl），协议判定随之
  const effectiveDomain = effectiveNodeDomain(node);
  const nodeProtocol = effectiveDomain.startsWith('https') ? 'https' : 'http';
  const wsProtocol = effectiveDomain.startsWith('https') ? 'wss' : 'ws';
  const host = effectiveDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');

  // 随机 WS 路径（agent 0.0.9+ 路由；面板最低支持 0.4.8，固定路径的更老分支已移除）
  const path = generateRandomPath();

  // 💡 中转选路统一走 agent-client 的共享调度器（allSites 门禁 / 自中转剔除语义一致）；
  //    PHP 反代节点（域名带 #）由 pickProxyTunnelFor 内部判据外，此处显式保持直连；
  //    节点级 relayMode（direct/force）同样交由调度器统一解释
  const isPhpProxyNode = node.domain.includes('#');
  const chosenProxy = isPhpProxyNode
    ? null
    : pickProxyTunnelFor(`${nodeProtocol}://${host}`, { relayMode: node.relayMode });

  if (chosenProxy) {
    const proxyHost = chosenProxy.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const proxyWsProtocol = chosenProxy.startsWith('https') ? 'wss' : 'ws';
    return `${proxyWsProtocol}://${proxyHost}/kisamaproxy/${nodeProtocol}://${host}/api/ws/${path}`;
  }

  return `${wsProtocol}://${host}/api/ws/${path}`;
};
</script>

<template>
  <div class="app">
    <header class="header" data-ai-id="ai-header-bar">
      <h1 aria-label="Kisama">
        <img src="/favicon.svg" alt="" width="30" height="30" class="header-logo" />
        isama
        <span class="version-chip" :title="`面板版本 ${panelVersion}`">{{ panelVersion }}</span>
      </h1>
      <!-- 📊 在线主机统计已迁至筛选排序工具栏（NodeFilterSort），header 只保留操作按钮 -->
      <div class="header-actions">
        <div class="action-group">
          <!-- 📊 在线主机统计：移回 header，钉在通知按钮前（移动端随按钮组换行紧凑展示） -->
          <span class="status-badge header-online-badge" data-ai-id="ai-header-online-stat" title="在线节点数 / 总节点数">
            在线: {{ onlineCount }} / {{ nodes.length }}
          </span>
          <NotificationCenter />
          <button class="btn secondary" data-ai-id="ai-header-theme" :title="themeBtnTitle" @click="cycleTheme">
            {{ themeMode === 'auto' ? '🌗' : themeMode === 'dark' ? '🌙' : '☀️' }}
          </button>
          <button
            class="btn secondary"
            data-ai-id="ai-header-webdav"
            :class="webDavLoggedIn ? (webdavLinkStatus === 'error' ? 'webdav-link-error' : 'webdav-logged-in') : ''"
            :title="!webDavLoggedIn
              ? '登录 WebDAV 以启用配置云同步'
              : webdavLinkStatus === 'error'
                ? `云端失联：${webdavLinkMessage || '最近一轮自动同步失败'}（点击管理账号）`
                : webdavLinkStatus === 'ok'
                  ? '云同步已登录且链路正常（点击管理账号）'
                  : '已登录，等待首轮自动同步探测链路（点击管理账号）'"
            @click="showWebDavLogin = true"
          >
            {{ !webDavLoggedIn ? '🔑 登录' : webdavLinkStatus === 'error' ? '⚠️ 已登录·失联' : '☁️ 已登录' }}
          </button>
          <button class="btn secondary" data-ai-id="ai-header-taskcenter" @click="showGlobalTaskCenter = true">🗂️ 任务中心</button>
          <button class="btn secondary" data-ai-id="ai-header-settings" @click="showGlobalSettings = true">⚙️ 设置</button>
          <button class="btn secondary" data-ai-id="ai-header-download" @click="showAgentDownload = true">⬇️ 探针下载</button>
          <button class="btn secondary" data-ai-id="ai-header-export" @click="handleExport">📤 导出</button>
          <label class="btn secondary" data-ai-id="ai-header-import" style="cursor: pointer;">
            📥 导入
            <input type="file" accept=".json" @change="handleImport" style="display: none" />
          </label>
        </div>

        <div class="action-group add-menu" ref="addMenuRef">
          <button
            type="button"
            class="btn primary add-menu-trigger"
            data-ai-id="ai-header-add"
            :aria-expanded="showAddMenu"
            aria-haspopup="menu"
            aria-controls="header-add-menu"
            @click="showAddMenu = !showAddMenu"
          >
            <span>➕ 添加</span>
            <span class="add-menu-chevron" :class="{ open: showAddMenu }" aria-hidden="true">▾</span>
          </button>
          <Transition name="add-menu">
            <div v-if="showAddMenu" id="header-add-menu" class="add-menu-popover" role="menu" data-ai-id="ai-header-add-menu">
              <button type="button" class="add-menu-item" role="menuitem" data-ai-id="ai-header-add-node" @click="openAddNode">
                <span aria-hidden="true">➕</span>
                <span>添加节点</span>
              </button>
              <button
                type="button"
                class="add-menu-item"
                role="menuitem"
                data-ai-id="ai-header-hub-import"
                title="从 kisama-hub 订阅拉取节点名单（GET /sub?format=json），免密钥节点走全局密钥兜底"
                @click="openHubImport"
              >
                <span aria-hidden="true">🛰️</span>
                <span>Hub 订阅</span>
              </button>
            </div>
          </Transition>
        </div>
      </div>
    </header>
    <AgentDownload 
      v-if="showAgentDownload" 
      :global-config="globalConfig" 
      @close="showAgentDownload = false"
    />
    <Setting
      v-model:visible="showGlobalSettings"
      :global-config="globalConfig"
      @save="handleSaveGlobalSettings"
    />
    <WebDavLogin
      v-model:visible="showWebDavLogin"
      @changed="refreshWebDavLoginState"
      @logged-in="handleInitialCloudSync"
    />
    <Transition name="modal">
      <!-- 🛰️ Hub 订阅导入：输入 hub 基址拉取 /sub?format=json 一次性导入节点名单 -->
      <div v-if="showHubImport" class="modal-overlay" @click.self="showHubImport = false">
        <div class="modal-content" style="max-width: 480px;">
          <div class="modal-header">
            <h3 data-ai-id="ai-hub-import-title">🛰️ 从 Hub 订阅导入</h3>
            <button class="btn icon" data-ai-id="ai-hub-import-close" @click="showHubImport = false">×</button>
          </div>
          <div class="hub-import-body">
            <p class="hub-import-desc">拉取 kisama-hub 的 <code>/sub?format=json</code> 订阅，把已注册节点批量导入面板：节点名即注册名、连接地址为中继地址（<code>hub/注册名</code>），免密钥节点走全局密钥兜底。</p>
            <input
              v-model="hubImportUrl"
              type="text"
              data-ai-id="ai-hub-import-url"
              class="hub-import-input"
              placeholder="https://hub.example.com"
              spellcheck="false"
              @keyup.enter="handleHubImport"
            />
            <div class="hub-import-actions">
              <button class="btn secondary" data-ai-id="ai-hub-import-cancel" @click="showHubImport = false">取消</button>
              <button
                class="btn primary"
                data-ai-id="ai-hub-import-confirm"
                :disabled="hubImporting || !hubImportUrl.trim()"
                @click="handleHubImport"
              >
                {{ hubImporting ? '⏳ 正在拉取...' : '📥 导入' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Transition>
    <Transition name="modal">
      <!-- 添加/编辑弹窗不支持点击外部关闭（防误触丢失已填内容），仅可通过 × / 取消 / 提交关闭 -->
      <div v-if="showForm" class="modal-overlay">
        <div class="modal-content" style="max-width: 880px;">
          <div class="modal-header">
            <h3>{{ editNode ? '✏️ 编辑节点' : '➕ 添加新节点' }}</h3>
            <button class="btn icon" @click="showForm = false; editNode = null">×</button>
          </div>
          <NodeForm
            :model-value="editNode || undefined"
            :is-edit="!!editNode"
            :global-config="globalConfig"
            @submit="(data) => (editNode ? handleEditSubmit(data) : handleAddSubmit(data))"
            @cancel="showForm = false; editNode = null"
          />
        </div>
      </div>
    </Transition>

    <NodeFilterSort @sync="handleSyncAll" @sync-offline="handleSyncOffline" />

    <main class="main">
      <NodeList 
          @edit-node="handleEdit" 
          @terminal="openTerminal"
          @files="openFileManager"
          @tasks="openTaskManager"
          @ai-prompt="openAiPrompt"
          @argo-tunnel="openArgoTunnel"
          @full-terminal="openTerminal2" 
          @update-agent="handleUpdateAgent"
          @add="showForm = true"
          @download="showAgentDownload = true"
          @sync="handleSyncAll"
          @settings="showGlobalSettings = true"
      />
      
    </main>

    <!-- 📖 返回监测面板入口：书页翻角样式，固定在视口右上角；
         未翻开时透明融入背景只显示返回图标，不占用页面顶部留白。
         通用设置里关联了监测面板地址或填写了接收端 PHP URL（默认同目录 index.html）才出现，点击新页签打开，完整名称与地址见悬停提示 -->
    <a
      v-if="statusBoardEffectiveUrl"
      class="status-board-fold"
      data-ai-id="ai-status-board-fold"
      :href="statusBoardEffectiveUrl"
      target="_blank"
      rel="noopener noreferrer"
      aria-label="返回监测面板 Kisama Infrastructure Status Board（新页签打开）"
      :title="`返回监测面板 Kisama Infrastructure Status Board（新页签打开）\n${statusBoardEffectiveUrl}`"
    >
      <span class="fold-back" aria-hidden="true"></span>
      <span class="fold-flap" aria-hidden="true"></span>
      <span class="fold-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false">
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" />
        </svg>
      </span>
    </a>

    <Transition name="global-toast">
      <div v-if="toastState.show" class="global-toast" :class="toastState.type">
        <span class="toast-icon">
          {{ toastState.type === 'success' ? '✅' : toastState.type === 'error' ? '❌' : 'ℹ️' }}
        </span>
        <span class="toast-message">{{ toastState.message }}</span>
      </div>
    </Transition>
  </div>

  <Terminal
    v-if="panels.terminal.node"
    v-model:visible="panels.terminal.visible"
    :node="panels.terminal.node"
    :global-config="globalConfig"
    :all-nodes="nodes"
    @close="closePanel('terminal')"
  />
  <FileManager
    v-if="panels.fileManager.node"
    v-model:visible="panels.fileManager.visible"
    :node="panels.fileManager.node"
    :global-config="globalConfig"
    @close="closePanel('fileManager')"
  />
  <TaskManager
    v-if="panels.taskManager.node"
    v-model:visible="panels.taskManager.visible"
    :node="panels.taskManager.node"
    :global-config="globalConfig"
    @close="closePanel('taskManager')"
  />
  <GlobalTaskCenter
    v-model:visible="showGlobalTaskCenter"
    :global-config="globalConfig"
    @close="showGlobalTaskCenter = false"
    @tasks="openNodeTasksFromCenter"
  />
  <AiPrompt
    v-if="panels.aiPrompt.node"
    v-model:visible="panels.aiPrompt.visible"
    :node="panels.aiPrompt.node"
    :global-config="globalConfig"
    @close="closePanel('aiPrompt')"
  />
  <ArgoTunnel
    v-if="panels.argoTunnel.node"
    v-model:visible="panels.argoTunnel.visible"
    :node="panels.argoTunnel.node"
    :global-config="globalConfig"
    @close="closePanel('argoTunnel')"
  />
  <Terminal2
    v-if="panels.terminal2.node"
    v-model:visible="panels.terminal2.visible"
    :node="panels.terminal2.node"
    :global-config="globalConfig"
    :node-id="panels.terminal2.node.id"
    :node-name="panels.terminal2.node.name"
    :ws-url="terminalWsUrl"
    @close="closePanel('terminal2')"
  />
  <!-- ⚠️ 全局确认弹窗 Host：useConfirm 的 Promise 化 confirmDialog() 渲染载体 -->
  <DialogModal
    v-model="confirmState.visible"
    :title="confirmState.opts?.title"
    :confirm-text="confirmState.opts?.confirmText"
    :cancel-text="confirmState.opts?.cancelText"
    :danger="confirmState.opts?.danger"
    :topmost="confirmState.opts?.topmost"
    @confirm="resolveConfirm(true)"
    @cancel="resolveConfirm(false)"
  >
    <p style="white-space: pre-wrap; line-height: 1.7;">{{ confirmState.opts?.message }}</p>
  </DialogModal>
  <UpdateModal
    v-if="showUpdateModal && targetUpdateNode"
    v-model:visible="showUpdateModal"
    :node="targetUpdateNode"
    :global-config="globalConfig"
    @confirm="handleExecuteUpdatePayload"
  />
  <NodePreview :node="hoveredNode" />
  <RecycleBin />
  <AiAssistant />

</template>
  
<style>
/* ========================================================
   1. 🌟 全局变量定义（浅色 + 暗色双主题，默认跟随系统）
   ======================================================== */
:root {
  color-scheme: light;

  /* ============ 弹层 z-index 阶梯（全站唯一登记处，弹窗/抽屉统一引用） ============ */
  --z-preview: 900;       /* 节点悬浮预览卡（低于一切弹层：任何弹窗/抽屉打开时都盖住它） */
  --z-header-menu: 950;   /* 顶栏下拉菜单：高于节点预览与页面内容，低于模态弹窗 */
  --z-modal-base: 1000;   /* 普通页面级弹窗（文件管理器/任务管理器/基础终端等重工作区） */
  --z-terminal: 1200;     /* 全能终端工作区（Terminal2）：盖过文件管理器/任务管理器/AI 命令/Argo 隧道等同级工作区弹窗 */
  --z-fab: 1500;          /* 悬浮按钮/悬浮件（回收站/通知中心入口/终端最小化悬浮窗） */
  --z-drawer: 2100;       /* 右侧抽屉（回收站/通知中心） */
  --z-dialog: 2200;       /* 确认对话框（永远盖过抽屉与普通弹窗） */
  --z-ai: 2300;           /* AI 助手悬浮层（盖过确认框：AI 操作模态内表单时面板仍可见可点，且不阻挡主页交互） */
  --z-ai-dialog: 2400;    /* AI 助手设置弹窗（属 AI 助手自身的配置界面，必须盖过 AI 助手面板，不被遮挡） */
  --z-toast: 9999;        /* 全局 toast / 全屏预览 */

  --bg: #f5f7fa;
  --card: #ffffff;
  --header-bg: #ffffff;
  --text: #1e293b;
  --muted: #64748b;
  --primary: #3b82f6;
  --primary-hover: #2563eb;
  --success: #10b981;
  --danger: #ef4444;
  --warning: #f59e0b;
  --border: #e2e8f0;
  --border-strong: #cbd5e1;

  --surface-2: #f8fafc;
  --surface-3: #f1f5f9;
  --hover-bg: #f8fafc;
  --btn-bg: #ffffff;
  --text-soft: #475569;
  --text-strong: #0f172a;

  --chip-online-bg: #ecfdf5;
  --chip-online-border: #a7f3d0;
  --chip-online-text: #065f46;
  --chip-offline-bg: #fef2f2;
  --chip-offline-border: #fecaca;
  --chip-offline-text: #991b1b;
  --chip-syncing-bg: #eff6ff;
  --chip-syncing-border: #bfdbfe;
  --chip-syncing-text: #1e40af;
  --chip-error-bg: #fff1f2;
  --chip-error-border: #fecdd3;
  --chip-error-text: #be123c;

  /* 🏷 主机能力标记胶囊（baseinfo.marks）：root/KVM/翼龙/systemd/FUSE 各一枚专属色 */
  --chip-mark-root-bg: #fffbeb;
  --chip-mark-root-border: #fcd34d;
  --chip-mark-root-text: #b45309;
  --chip-mark-kvm-bg: #f5f3ff;
  --chip-mark-kvm-border: #c4b5fd;
  --chip-mark-kvm-text: #6d28d9;
  --chip-mark-ptero-bg: #f0fdfa;
  --chip-mark-ptero-border: #5eead4;
  --chip-mark-ptero-text: #0f766e;
  --chip-mark-systemd-bg: #eff6ff;
  --chip-mark-systemd-border: #93c5fd;
  --chip-mark-systemd-text: #1d4ed8;
  --chip-mark-fuse-bg: #fdf2f8;
  --chip-mark-fuse-border: #fbcfe8;
  --chip-mark-fuse-text: #be185d;
  --chip-mark-netadmin-bg: #fff7ed;
  --chip-mark-netadmin-border: #fdba74;
  --chip-mark-netadmin-text: #c2410c;
  /* 配置类标记（agent 0.6.4 起 kstore/kmode1/kmode2）：持久化=翠绿、KMODE·1=青、KMODE·2=靛蓝 */
  --chip-mark-kstore-bg: #ecfdf5;
  --chip-mark-kstore-border: #6ee7b7;
  --chip-mark-kstore-text: #047857;
  --chip-mark-kmode1-bg: #ecfeff;
  --chip-mark-kmode1-border: #67e8f9;
  --chip-mark-kmode1-text: #0e7490;
  --chip-mark-kmode2-bg: #eef2ff;
  --chip-mark-kmode2-border: #a5b4fc;
  --chip-mark-kmode2-text: #4338ca;

  --hover-tint-green: #f0fdf4;
  --hover-tint-purple: #f5f3ff;
  --hover-tint-teal: #f0fdfa;
  --hover-tint-red: #fef2f2;
  --code-bg: #1e293b;

  --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);
  --shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);
  --shadow-lg: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1);
  --radius: 16px;
  --radius-sm: 10px;
}

:root[data-theme='dark'] {
  color-scheme: dark;

  --bg: #0f172a;
  --card: #1e293b;
  --header-bg: #16213a;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --border: #334155;
  --border-strong: #475569;

  --surface-2: #1b2942;
  --surface-3: #24344d;
  --hover-bg: #26344c;
  --btn-bg: #1e293b;
  --text-soft: #cbd5e1;
  --text-strong: #f1f5f9;

  --chip-online-bg: rgba(16, 185, 129, 0.15);
  --chip-online-border: rgba(16, 185, 129, 0.4);
  --chip-online-text: #34d399;
  --chip-offline-bg: rgba(239, 68, 68, 0.15);
  --chip-offline-border: rgba(239, 68, 68, 0.4);
  --chip-offline-text: #f87171;
  --chip-syncing-bg: rgba(59, 130, 246, 0.15);
  --chip-syncing-border: rgba(59, 130, 246, 0.4);
  --chip-syncing-text: #60a5fa;
  --chip-error-bg: rgba(244, 63, 94, 0.15);
  --chip-error-border: rgba(244, 63, 94, 0.4);
  --chip-error-text: #fb7185;

  /* 🏷 主机能力标记胶囊（深色档）：半透明底 + 亮字，投影在暗色卡片上自动适配 */
  --chip-mark-root-bg: rgba(245, 158, 11, 0.15);
  --chip-mark-root-border: rgba(245, 158, 11, 0.4);
  --chip-mark-root-text: #fbbf24;
  --chip-mark-kvm-bg: rgba(124, 58, 237, 0.16);
  --chip-mark-kvm-border: rgba(124, 58, 237, 0.45);
  --chip-mark-kvm-text: #c4b5fd;
  --chip-mark-ptero-bg: rgba(13, 148, 136, 0.15);
  --chip-mark-ptero-border: rgba(13, 148, 136, 0.4);
  --chip-mark-ptero-text: #2dd4bf;
  --chip-mark-systemd-bg: rgba(59, 130, 246, 0.15);
  --chip-mark-systemd-border: rgba(59, 130, 246, 0.4);
  --chip-mark-systemd-text: #60a5fa;
  --chip-mark-fuse-bg: rgba(236, 72, 153, 0.14);
  --chip-mark-fuse-border: rgba(236, 72, 153, 0.4);
  --chip-mark-fuse-text: #f9a8d4;
  --chip-mark-netadmin-bg: rgba(249, 115, 22, 0.15);
  --chip-mark-netadmin-border: rgba(249, 115, 22, 0.4);
  --chip-mark-netadmin-text: #fb923c;
  --chip-mark-kstore-bg: rgba(16, 185, 129, 0.15);
  --chip-mark-kstore-border: rgba(16, 185, 129, 0.4);
  --chip-mark-kstore-text: #34d399;
  --chip-mark-kmode1-bg: rgba(6, 182, 212, 0.15);
  --chip-mark-kmode1-border: rgba(6, 182, 212, 0.4);
  --chip-mark-kmode1-text: #22d3ee;
  --chip-mark-kmode2-bg: rgba(99, 102, 241, 0.16);
  --chip-mark-kmode2-border: rgba(99, 102, 241, 0.45);
  --chip-mark-kmode2-text: #a5b4fc;

  --hover-tint-green: rgba(16, 185, 129, 0.12);
  --hover-tint-purple: rgba(124, 58, 237, 0.18);
  --hover-tint-teal: rgba(13, 148, 136, 0.12);
  --hover-tint-red: rgba(239, 68, 68, 0.12);
  --code-bg: #0b1120;

  --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.3);
  --shadow: 0 4px 6px -1px rgb(0 0 0 / 0.4), 0 2px 4px -2px rgb(0 0 0 / 0.4);
  --shadow-lg: 0 10px 15px -3px rgb(0 0 0 / 0.5), 0 4px 6px -4px rgb(0 0 0 / 0.4);
}

:root,
html,
body {
  background-color: var(--bg);
  color: var(--text);
}

/* ========================================================
   1.5 📱 移动端基底层（基准字号迁移 + 触控/安全区约定）
   ======================================================== */
:root {
  /* 基准字号：全站 rem 的根（自模板 style.css 迁移，保持既有视觉不变） */
  font-size: 18px;
  letter-spacing: 0.18px;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;

  /* 安全区变量（viewport-fit=cover，刘海/圆角屏内容不顶边） */
  --safe-top: env(safe-area-inset-top, 0px);
  --safe-bottom: env(safe-area-inset-bottom, 0px);
  --safe-left: env(safe-area-inset-left, 0px);
  --safe-right: env(safe-area-inset-right, 0px);
}

@media (max-width: 1024px) {
  :root {
    font-size: 16px;
  }
}

/* 消除移动端点击高亮闪烁 */
html {
  -webkit-tap-highlight-color: transparent;
}

/* 双击缩放误触禁用（保留 dblclick 与滚动）；防下拉刷新误触 */
body {
  touch-action: manipulation;
  overscroll-behavior-y: none;
}

/* #app 布局基座（自模板 style.css 迁移） */
#app {
  max-width: 100%;
  margin: 0 auto;
  text-align: center;
  min-height: 100svh;
  display: flex;
  flex-direction: column;
}

/* ========================================================
   2. 🧱 基础核心 Reset 与滚动条重塑
   ======================================================== */
* { 
  box-sizing: border-box; 
  margin: 0; 
  padding: 0; 
}

body {
  font-family: 'Inter', system-ui, -apple-system, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.app {
  max-width: 1440px;
  margin: 0 auto;
  padding: 24px 20px;
  min-height: 100vh;
  width: 100%;
}

.main { 
  margin-top: 24px; 
}

::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: var(--bg); }
::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 10px; }
::-webkit-scrollbar-thumb:hover { background: var(--muted); }


/* ========================================================
   3. 🧭 顶部导航条（Header）与响应式栅格布局合并
   ======================================================== */
.header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 20px 28px; 
  background: var(--header-bg);
  border-radius: var(--radius);
  margin-bottom: 28px;
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
  flex-wrap: wrap;
  gap: 20px;          
}

.header h1 {
  font-size: 1.6rem;
  font-weight: 600;
  letter-spacing: -0.02em;
  background: linear-gradient(135deg, var(--primary) 0%, #8b5cf6 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  display: flex;
  align-items: baseline; /* 图标底边=字形底，直接对齐文字基线 */
  gap: 1px; /* viewBox 已紧贴字形，无透明留白，1px 即可衔接 */
}

/* 🖼️ 标题首字母图标：viewBox 紧贴字形，底边即 K 底，基线对齐即可 */
.header-logo {
  align-self: baseline;
}

/* 🏷️ 标题旁的面板版本号（无角标样式，作为标题文字的一部分贴合显示） */
.version-chip {
  font-size: 0.875rem;
  font-weight: 400;
  letter-spacing: 0;
  font-family: inherit;
  color: var(--muted);
  -webkit-text-fill-color: currentColor;
  cursor: default;
  white-space: nowrap;
  vertical-align: baseline;
  margin-left: 4px; /* 贴合显示，留一点空隙避免与标题末字母相碰 */
}

/* ⚠️ 限定 .header 后代：.header-actions 也是 DialogModal 等弹窗头部的类名，
   无限定会泄漏 flex:1/justify-content 进弹窗，把弹窗标题按钮挤到标题旁 */
.header .header-actions {
  display: flex;
  align-items: center;
  gap: 24px;
  flex-wrap: wrap;
  justify-content: flex-end;
  flex: 1;
}

.action-group {
  display: flex;
  align-items: center;
  gap: 8px;  
}

.add-menu {
  position: relative;
  flex: 0 0 auto;
}

.add-menu-trigger {
  white-space: nowrap;
}

.add-menu-chevron {
  font-size: 0.75rem;
  transition: transform 0.15s ease;
}

.add-menu-chevron.open {
  transform: rotate(180deg);
}

.add-menu-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: var(--z-header-menu);
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 200px;
  padding: 6px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-lg);
}

.add-menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 40px;
  padding: 9px 12px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 0.9rem;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease;
}

.add-menu-item:hover,
.add-menu-item:focus-visible {
  background: var(--hover-bg);
}

.add-menu-item:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}

.add-menu-enter-active,
.add-menu-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}

.add-menu-enter-from,
.add-menu-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.status-badge {
  padding: 6px 14px;
  background: var(--chip-syncing-bg);
  border-radius: 40px;
  font-size: 0.85rem;
  font-weight: 500;
  color: var(--primary);
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--chip-syncing-border);
  white-space: nowrap;
}

@media (max-width: 768px) {
  .header {
    /* 📱 行式换行布局：按钮组整块换到标题下方 */
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    padding: 16px;
    gap: 12px;
  }
  .header .header-actions {
    flex: 1 1 100%;
    justify-content: flex-start;
    gap: 12px;
  }
  .action-group {
    width: 100%;
    justify-content: flex-start;
    flex-wrap: wrap;
  }
  .add-menu-popover {
    left: 0;
    right: auto;
    max-width: calc(100vw - 64px);
  }
  /* 📱 在线统计徽章随按钮组换行，紧凑化避免挤压操作按钮 */
  .status-badge.header-online-badge {
    padding: 4px 10px;
    font-size: 0.78rem;
  }
}

/* 📱 触屏设备（无 hover：手机/平板）：按钮触控目标加高 + 安全区留白 */
@media (pointer: coarse) and (hover: none) {
  .btn {
    min-height: 40px;
  }
  /* 刘海/圆角屏：内容区避开安全区（配合 viewport-fit=cover） */
  .app {
    padding-top: calc(16px + var(--safe-top));
    padding-bottom: calc(24px + var(--safe-bottom));
    padding-left: calc(16px + var(--safe-left));
    padding-right: calc(16px + var(--safe-right));
  }
}


/* ========================================================
   4. ⚡ 按钮控制系统（Buttons）
   ======================================================== */
.btn {
  padding: 10px 18px;
  border: none;
  border-radius: 40px;
  cursor: pointer;
  font-weight: 500;
  font-size: 0.9rem;
  transition: all 0.15s ease;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--btn-bg);
  border: 1px solid var(--border);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

.btn.primary {
  padding: 10px 20px; 
  background: var(--primary);
  border-color: var(--primary);
  color: white;
  box-shadow: var(--shadow);
}
.btn.primary:hover {
  background: var(--primary-hover);
  transform: scale(0.98);
}

.btn.secondary {
  padding: 8px 14px; 
  font-size: 0.85rem;
  background: var(--btn-bg);
  border-color: var(--border);
  color: var(--text);
}
.btn.secondary:hover {
  background: var(--hover-bg);
  border-color: var(--border-strong);
}
.btn.secondary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* ========================================================
   4.5 ↩️ 监测面板书页翻角入口（网站右上角）
   收起（默认）＝完全透明融入页面背景，只在右上角浮着一枚「返回」图标；
   悬停时沿对角线翻开一个书页角：
     .fold-back   底页背衬——占右上三角，悬停时淡入，折起后从角位露出
     .fold-flap   可翻起的页角——占右上三角，悬停时绕左上→右下折痕
                  3D 翻落到左下（露出底页），移开回落并淡出
     .fold-icon   ↩️ 返回 SVG——不随纸面翻转（会镜像）：静止居中，
                  翻开后滑到露出的底页三角中心
   交互：鼠标移入（仅 hover+fine 指针）翻开角；键盘聚焦/触屏按住同待遇。
   定位：fixed 恒贴视口右上角，不占用页面顶部留白（.app 保持原生 padding），
   超宽屏也不跟随内容区右缘。
   层级取 --z-preview 与 --z-header-menu 之间：盖住页面内容，但低于一切弹窗/抽屉/确认框
   ======================================================== */
.status-board-fold {
  position: fixed;
  right: var(--safe-right);
  top: var(--safe-top);
  width: 64px;
  height: 64px;
  z-index: 940;
  display: block;
  text-decoration: none;
  -webkit-tap-highlight-color: transparent;
  /* 3D 透视：翻开时纸角向观察者抬起，折叠过程有纵深 */
  perspective: 520px;
}

/* 底页背衬：只占右上三角；静止透明隐藏，悬停快速淡入，移开延迟到页角回落时淡出 */
.status-board-fold .fold-back {
  position: absolute;
  inset: 0;
  clip-path: polygon(0 0, 100% 0, 100% 100%);
  background:
    linear-gradient(225deg, rgba(0, 0, 0, 0) 55%, rgba(0, 0, 0, 0.18) 100%),
    linear-gradient(135deg, var(--surface-2) 0%, var(--surface-3) 100%);
  opacity: 0;
  transition: opacity 0.16s linear 0.36s;
  z-index: 1;
}

/* 可翻起的页角（右上三角）：静止完全透明，仅剩图标融入背景。
   折痕即方块对角线左上(0,0)→右下(100%,100%)，transform-origin 在轴心；
   绕该轴旋转 180° 后右上三角正好落到左下三角位置，轴取 (1,1,0) 负角
   让纸角先朝观察者（+z）掀起再翻下，而不是穿进纸面背后。
   不设 backface-visibility: hidden——翻过 90° 后看到纸背，整片消失即穿帮；
   135° 渐变沿对角线对称，翻面后观感与纸背渐变一致 */
.status-board-fold .fold-flap {
  position: absolute;
  inset: 0;
  clip-path: polygon(0 0, 100% 0, 100% 100%);
  background: linear-gradient(135deg, var(--primary) 0%, var(--primary-hover) 100%);
  transform-origin: 50% 50%;
  transform: rotate3d(1, 1, 0, 0deg);
  opacity: 0;
  transition:
    transform 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
    filter 0.52s ease,
    opacity 0.16s linear 0.36s;
  will-change: transform, opacity;
  z-index: 2;
}

/* ↩️ 返回图标独立叠层：静止居中、以柔和的次要色融入背景；
   翻开后滑到露出的底页三角中心，不随纸面翻转以免镜像，也不压折痕对角线 */
.status-board-fold .fold-icon {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: grid;
  place-items: center;
  color: var(--muted);
  line-height: 0;
  pointer-events: none;
  filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.16));
  transition:
    left 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
    top 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
    transform 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
    color 0.24s ease;
  z-index: 3;
}

.status-board-fold .fold-icon svg {
  display: block;
  width: 22px;
  height: 22px;
}

/* 悬停＝翻开页角（仅限支持 hover 的指针设备）：
   背衬与纸角快速淡入、纸角向观察者掀起并折到左下，图标滑到露出三角中心并提亮主色 */
@media (hover: hover) and (pointer: fine) {
  .status-board-fold:hover .fold-back {
    opacity: 1;
    transition: opacity 0.12s linear 0s;
  }

  .status-board-fold:hover .fold-flap {
    opacity: 1;
    transform: rotate3d(1, 1, 0, -180deg);
    filter: drop-shadow(-3px 3px 4px rgba(0, 0, 0, 0.3)) brightness(0.96);
    transition:
      transform 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
      filter 0.52s ease,
      opacity 0.14s linear 0s;
  }

  .status-board-fold:hover .fold-icon {
    left: 66.667%;
    top: 33.333%;
    transform: translate(-50%, -50%) scale(1.06);
    color: var(--primary);
  }
}

/* 键盘聚焦与触屏按下同悬停待遇：页角同样翻开，另加焦点描边 */
.status-board-fold:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -3px;
}

.status-board-fold:focus-visible .fold-back,
.status-board-fold:active .fold-back {
  opacity: 1;
  transition: opacity 0.12s linear 0s;
}

.status-board-fold:focus-visible .fold-flap,
.status-board-fold:active .fold-flap {
  opacity: 1;
  transform: rotate3d(1, 1, 0, -180deg);
  filter: drop-shadow(-3px 3px 4px rgba(0, 0, 0, 0.3)) brightness(0.96);
  transition:
    transform 0.52s cubic-bezier(0.3, 0.72, 0.3, 1),
    filter 0.52s ease,
    opacity 0.14s linear 0s;
}

.status-board-fold:focus-visible .fold-icon,
.status-board-fold:active .fold-icon {
  left: 66.667%;
  top: 33.333%;
  transform: translate(-50%, -50%) scale(1.06);
  color: var(--primary);
}

@media (prefers-reduced-motion: reduce) {
  .status-board-fold .fold-back,
  .status-board-fold .fold-flap,
  .status-board-fold .fold-icon {
    transition: none;
  }
}

/* 📱 窄屏：折角缩至 52px（仍高于 44px 触控目标下限）；同样不占用顶部留白 */
@media (max-width: 768px) {
  .status-board-fold {
    width: 52px;
    height: 52px;
  }

  .status-board-fold .fold-icon svg {
    width: 19px;
    height: 19px;
  }
}

/* 🔑 登录按钮的已登录态：绿色胶囊提示云同步已就绪 */
.btn.webdav-logged-in {
  color: var(--chip-online-text);
  border-color: var(--chip-online-border);
  background: var(--chip-online-bg);
}

/* ⚠️ 已登录但云端失联：黄色警示态（配置仍在本地，仅链路不可达） */
.btn.webdav-link-error {
  color: var(--warning);
  border-color: rgba(245, 158, 11, 0.4);
  background: rgba(245, 158, 11, 0.12);
}

.btn.icon {
  padding: 10px 12px;
  border-radius: 40px;
  background: var(--btn-bg);
}
.btn.icon:hover {
  background: var(--surface-3);
}
.btn.icon.danger:hover {
  background: var(--chip-offline-bg);
  border-color: var(--danger);
  color: var(--danger);
}

.btn-sm {
  padding: 6px 14px;
  font-size: 0.8rem;
}


/* ========================================================
   5. 📋 表单与配置面板系统（Forms）
   ======================================================== */
.grid-form {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.form-section h4 {
  margin-bottom: 12px;
  font-size: 0.95rem;
  color: var(--primary);
  display: flex;
  align-items: center;
  gap: 8px;
}

.form-group {
  margin-bottom: 18px;
}
.form-group label {
  font-size: 0.9rem;
  font-weight: 500;
  color: var(--text);
  margin-bottom: 6px;
  display: block;
}
.form-group input,
.form-group textarea {
  width: 100%;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  border: 1.5px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  font-size: 0.95rem;
  transition: border 0.15s;
}
.form-group input:focus,
.form-group textarea:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1);
}
.form-group textarea {
  font-family: 'SF Mono', 'Menlo', monospace;
  resize: vertical;
  min-height: 100px;
}

.input-error { border-color: var(--danger) !important; }
.error-message { color: var(--danger); font-size: 0.8rem; margin-top: 6px; }

.readonly-style {
  background-color: var(--surface-2);
  font-size: 0.85rem !important;
}
.readonly-input {
  background-color: var(--surface-3) !important;
  color: var(--muted) !important;
  cursor: not-allowed;
  border-style: dashed !important;
}

.label-with-action {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}

.divider {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 15px 0;
}


/* ========================================================
   6. 📥 代理下载及快捷小组件风格
   ======================================================== */
.download-link {
  font-size: 0.75rem;
  color: var(--primary);
  text-decoration: underline;
  cursor: pointer;
}
.download-link:hover {
  color: var(--primary-hover);
}

.quick-actions {
  background: var(--chip-syncing-bg);
  padding: 12px 16px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20px;
  border: 1px solid var(--chip-syncing-border);
}
.quick-actions span {
  font-weight: 600;
  font-size: 0.9rem;
  color: var(--chip-syncing-text);
}
/* 📱 窄屏收纳（登录云同步横幅/设置横幅通用）：文本整行可换行，按钮组换到下一行右对齐，
   防止长 URL + 恒不收缩的按钮组把按钮挤出视口 */
@media (max-width: 560px) {
  .quick-actions {
    flex-wrap: wrap;
    row-gap: 10px;
  }
  .quick-actions span {
    flex: 1 1 100%;
    min-width: 0;
    word-break: break-all;
    white-space: normal;
    line-height: 1.5;
  }
  .quick-actions .quick-actions-btns {
    margin-left: auto;
  }
}

.toggle-link {
  cursor: pointer;
  color: #409eff; 
  font-size: 13px;
  margin-top: -5px; 
  margin-bottom: 10px;
  user-select: none;
  transition: color 0.2s;
}
.toggle-link:hover {
  opacity: 0.8;
  text-decoration: underline;
}

/* ========================================================
   6.5 🏷 主机能力标记胶囊（baseinfo.marks，agent 0.6.0+）
       全局基类 + 十色修饰：NodeCard（全量十枚）/ NodeTable（单枚身份）
       / NodePreview（预览能力行）三处共用，大小覆写见各组件 scoped
   ======================================================== */
.mark-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  cursor: help;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--muted);
}
.mark-chip.mark-root        { background: var(--chip-mark-root-bg); border-color: var(--chip-mark-root-border); color: var(--chip-mark-root-text); }
.mark-chip.mark-kvm         { background: var(--chip-mark-kvm-bg); border-color: var(--chip-mark-kvm-border); color: var(--chip-mark-kvm-text); }
.mark-chip.mark-pterodactyl { background: var(--chip-mark-ptero-bg); border-color: var(--chip-mark-ptero-border); color: var(--chip-mark-ptero-text); }
.mark-chip.mark-systemd     { background: var(--chip-mark-systemd-bg); border-color: var(--chip-mark-systemd-border); color: var(--chip-mark-systemd-text); }
.mark-chip.mark-fuse        { background: var(--chip-mark-fuse-bg); border-color: var(--chip-mark-fuse-border); color: var(--chip-mark-fuse-text); }
.mark-chip.mark-netadmin    { background: var(--chip-mark-netadmin-bg); border-color: var(--chip-mark-netadmin-border); color: var(--chip-mark-netadmin-text); }
.mark-chip.mark-kstore      { background: var(--chip-mark-kstore-bg); border-color: var(--chip-mark-kstore-border); color: var(--chip-mark-kstore-text); }
.mark-chip.mark-kmode1      { background: var(--chip-mark-kmode1-bg); border-color: var(--chip-mark-kmode1-border); color: var(--chip-mark-kmode1-text); }
.mark-chip.mark-kmode2      { background: var(--chip-mark-kmode2-bg); border-color: var(--chip-mark-kmode2-border); color: var(--chip-mark-kmode2-text); }
/* ========================================================
   7. 🔮 模态弹窗与动态反馈系统（Modal, Toast）
   ======================================================== */
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.3);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--z-modal-base);
  padding: 20px;
}

.modal-content {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 24px;
  width: 100%;
  max-width: 560px;
  max-height: 90vh;
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
  animation: modalSlideIn 0.2s ease;
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 20px;
}
.modal-header h3 {
  font-size: 1.3rem;
  font-weight: 600;
}
.modal-header .header-actions {
  display: flex;
  gap: 10px;
  align-items: center;
}

.modal-body { padding: 8px 0; }
.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.hint {
  font-size: 0.85rem;
  color: var(--muted);
  margin-bottom: 20px;
}

/* ============ ✨ 新增：高维全局统一胶囊样式的 Toast 展现 ============ */
.global-toast {
  position: fixed;
  bottom: 30px;
  left: 50%;
  transform: translateX(-50%);
  min-width: 300px;
  max-width: 70vw;
  padding: 14px 24px;
  background: #1e293b;
  color: white;
  border-radius: 50px;
  box-shadow: 0 20px 30px -8px rgba(0, 0, 0, 0.25);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  font-size: 1rem;
  font-weight: 500;
  z-index: var(--z-toast);
  pointer-events: none;
  backdrop-filter: blur(8px);
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.global-toast.success { background: #0f766e; }
.global-toast.error { background: #b91c1c; }
.global-toast.info { background: #2563eb; }
.toast-icon { font-size: 1.4rem; line-height: 1; }
.toast-message { word-break: break-word; }


/* ========================================================
   8. 🎬 核心动画库（Animations）
   ======================================================== */
.animate-fade {
  transition: all 0.3s ease;
}

@keyframes modalSlideIn {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

/* Vue 内置 Transition 路由过渡态控制 */
.modal-enter-active, .modal-leave-active { transition: opacity 0.2s; }
.modal-enter-from, .modal-leave-to { opacity: 0; }

.fade-enter-active, .fade-leave-active { transition: opacity 0.2s, transform 0.2s; }
.fade-enter-from, .fade-leave-to { opacity: 0; transform: translateY(10px); }

.v-show-hide-enter-active, .v-show-hide-leave-active { transition: opacity 0.3s ease, transform 0.3s ease; }
.v-show-hide-enter-from, .v-show-hide-leave-to { opacity: 0; transform: translateY(-10px); }

.toast-enter-active, .toast-leave-active { transition: all 0.3s cubic-bezier(0.18, 0.89, 0.32, 1.28); }
.toast-enter-from { opacity: 0; transform: translate(-50%, 20px); }
.toast-leave-to { opacity: 0; transform: translate(-50%, 10px); }

/* 全局统一胶囊通知动画流 */
.global-toast-enter-active, .global-toast-leave-active { transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1); }
.global-toast-enter-from { opacity: 0; transform: translateX(-50%) translateY(30px); }
.global-toast-leave-to { opacity: 0; transform: translateX(-50%) translateY(-20px); }

/* ========================================================
   9. 🌙 暗色模式通用兜底（重面板工具界面）
   ======================================================== */
:root[data-theme='dark'] .filemanager-modal,
:root[data-theme='dark'] .picker-container,
:root[data-theme='dark'] .update-panel-container,
:root[data-theme='dark'] .argo-modal,
:root[data-theme='dark'] .ai-modal,
:root[data-theme='dark'] .dialog-content {
  background: var(--card);
  border-color: var(--border);
  color: var(--text);
}
:root[data-theme='dark'] .update-panel-container,
:root[data-theme='dark'] .filemanager-modal h3,
:root[data-theme='dark'] .argo-modal h3,
:root[data-theme='dark'] .ai-modal h3,
:root[data-theme='dark'] .picker-header h5,
:root[data-theme='dark'] .custom-file-zone h4 {
  color: var(--text);
}
:root[data-theme='dark'] .fm-header,
:root[data-theme='dark'] .fm-footer,
:root[data-theme='dark'] .task-manager-footer {
  background: var(--header-bg);
  border-color: var(--border);
}
/* 文件管理编辑区：深色下保留较深的内阴影质感（浅色为基础样式已在组件内用主题变量定义） */
:root[data-theme='dark'] .preview-content {
  box-shadow: inset 0 4px 12px rgba(0, 0, 0, 0.3);
}
:root[data-theme='dark'] .fm-toolbar {
  background: var(--surface-2);
  border-color: var(--border);
}
:root[data-theme='dark'] .fm-toolbar button,
:root[data-theme='dark'] .picker-back-btn,
:root[data-theme='dark'] .file-browse-btn {
  background: var(--btn-bg);
  border-color: var(--border);
  color: var(--text-soft);
}
:root[data-theme='dark'] .fm-toolbar button:hover:not(:disabled) {
  background: var(--hover-bg);
  border-color: var(--border-strong);
  color: var(--text);
}
:root[data-theme='dark'] .file-table th {
  background: var(--surface-2);
  color: var(--muted);
  border-color: var(--border);
}
:root[data-theme='dark'] .file-table td {
  color: var(--text-soft);
  border-color: var(--border);
}
:root[data-theme='dark'] .file-table tr:hover { background: var(--hover-bg); }
:root[data-theme='dark'] .file-table tr.selected { background: var(--chip-syncing-bg); }
:root[data-theme='dark'] .breadcrumb,
:root[data-theme='dark'] .dir-list {
  background: var(--card);
  border-color: var(--border);
}
:root[data-theme='dark'] .file-info {
  background: var(--surface-3);
  border-color: var(--border-strong);
}
:root[data-theme='dark'] .file-info code {
  background: var(--surface-2);
  color: var(--text);
}
:root[data-theme='dark'] .argo-status,
:root[data-theme='dark'] .info-section,
:root[data-theme='dark'] .picker-path-bar {
  background: var(--surface-2);
  border-color: var(--border);
  color: var(--text-soft);
}
:root[data-theme='dark'] .custom-select,
:root[data-theme='dark'] .custom-input,
:root[data-theme='dark'] .custom-select-grouped,
:root[data-theme='dark'] .custom-input-grouped {
  background: var(--btn-bg);
  color: var(--text);
  border-color: var(--border-strong);
}
:root[data-theme='dark'] .custom-file-zone h4 { color: var(--text); }
:root[data-theme='dark'] .form-group label,
:root[data-theme='dark'] .form-section h4 { color: var(--text); }
:root[data-theme='dark'] .bg-danger-capsule {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.35);
  color: #fca5a5;
}
:root[data-theme='dark'] .error-banner {
  background: var(--chip-error-bg);
  border-color: var(--chip-error-border);
  color: var(--chip-error-text);
}
:root[data-theme='dark'] .picker-item {
  color: var(--text-soft);
  border-color: var(--border);
}
:root[data-theme='dark'] .picker-item:hover {
  background: var(--hover-bg);
  color: var(--text);
}
:root[data-theme='dark'] .select-input {
  background: var(--btn-bg);
  color: var(--text);
  border-color: var(--border);
}

/* 🛰️ Hub 订阅导入小弹窗（App.vue 内联，仅此一处使用） */
.hub-import-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.hub-import-desc {
  font-size: 0.85rem;
  color: var(--muted, #64748b);
  line-height: 1.5;
  margin: 0;
}
.hub-import-desc code {
  font-size: 0.8rem;
  background: var(--surface-3);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 6px;
  padding: 1px 6px;
}
.hub-import-input {
  padding: 10px 12px;
  border-radius: var(--radius-sm, 10px);
  border: 1.5px solid var(--border, #e2e8f0);
  background: var(--btn-bg);
  color: var(--text, #1e293b);
  font-size: 0.95rem;
  width: 100%;
  box-sizing: border-box;
}
.hub-import-input:focus {
  outline: none;
  border-color: var(--primary, #3b82f6);
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1);
}
.hub-import-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* 📱 移动端适配（主断点 768px） */
@media (max-width: 768px) {
  .hub-import-actions {
    flex-direction: column-reverse;
  }
  .hub-import-actions .btn {
    width: 100%;
  }
}
</style>