<script setup lang="ts">
import { ref, computed, watch } from 'vue';
// 💡 密钥引擎（@noble/curves）与 ZIP 压缩（fflate）体量大且仅在生成密钥/导出配置包时需要：
//    使用处动态 import 惰性加载，移出首屏主 chunk
let keyLib: Promise<typeof import('../lib/generate_key')> | null = null;
const loadKeyLib = () => (keyLib ??= import('../lib/generate_key'));
import { validatePemKey } from "../lib/validatePemKey";
import { sanitizeKeyInput } from '../lib/key-normalize';
// 💡 ✨ 引入刚才升级好的安保网络层单例
import { AgentClient, statusPageNodeSummary } from '../lib/agent-client'; //
import { readProxyConfig, probeDomains } from '../lib/proxy-health'; //
import { useConfirm } from '../composables/useConfirm';
// ☁️ 状态页推送节点名单统一取自 useNodes（单一数据源）
// 📊 监测面板关联地址同源：useNodes 持唯一状态（顶栏入口直接消费），本页只持表单草稿与校验提示
import { useNodes, normalizeStatusBoardUrl, deriveStatusBoardUrl } from '../composables/useNodes';
import { useToast } from '../composables/useToast';
// ⚙️ 后台轮询可调参数（三循环开关+周期的开机读取与保存应用）
import { taskDaemon, type PollPrefs } from '../lib/task-daemon';
const { showToast } = useToast();
const { confirmDialog } = useConfirm();
const { statusBoardUrl, saveStatusBoardUrl } = useNodes();

const props = defineProps<{
  visible: boolean;
  globalConfig: any;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'save', payload: { config: any; customStyle: string; customScript: string }): void;
}>();

// ---- Tab 状态 ----
const activeTab = ref<'keys' | 'general' | 'styles' | 'scripts'>('keys'); //

// ---- 密钥及脚本样式状态保持原有不变 ----
const showEcdsaPub = ref(false); //
const showEciesPub = ref(false); //
const globalErrors = ref({ ecdsa: '', ecies: '' }); //
const isGenerating = ref(false); //

const globalForm = ref({ ecdsaPrivateKey: '', ecdsaPublicKey: '', eciesPrivateKey: '', eciesPublicKey: '' }); //
const customStyle = ref(''); //
const customScript = ref(''); //

// ---- 样式/脚本编辑区行号栏（与 FileManager 编辑器同款：行号随滚动同步，编辑区不换行保证逐行对齐） ----
const styleGutter = ref<HTMLElement | null>(null);
const scriptGutter = ref<HTMLElement | null>(null);
const styleLines = computed(() => (customStyle.value ? customStyle.value.split('\n').length : 0));
const scriptLines = computed(() => (customScript.value ? customScript.value.split('\n').length : 0));
function gutterText(lines: number): string {
  const nums: number[] = [];
  for (let i = 1; i <= lines; i++) nums.push(i);
  return nums.join('\n');
}
function onEditorScroll(e: Event, gutter: HTMLElement | null) {
  if (gutter) gutter.scrollTop = (e.target as HTMLElement).scrollTop;
}

// ---- 中转代理隧道路由状态保持原有不变 ----
const proxyEnabled = ref(false); 
const proxyAllSites = ref(false);
const proxyDomains = ref<string[]>([]); 
const newDomainInput = ref(''); 
const domainStatuses = ref<Record<string, 'checking' | 'available' | 'unavailable'>>({}); //

// ---- 通用状态页面发布控制状态 ----
const statusPageEnabled = ref(false); //
const statusPageUrl = ref(''); //
const statusPageToken = ref(''); //
const statusPageSyncStatus = ref<'idle' | 'syncing' | 'success' | 'error'>('idle'); //

// ---- 📊 监测面板（Kisama Infrastructure Status Board）关联地址草稿 ----
const statusBoardInput = ref(''); //
const statusBoardError = ref(''); //
// 留空时的默认地址：跟随表单里的接收端 PHP URL 实时推导（同目录 index.html），仅用于占位/提示预览
const statusBoardDefaultPreview = computed(() => deriveStatusBoardUrl(statusPageUrl.value));
// 输入框悬停说明：自定义/默认回退/无有效接收端三种状态的说明全部收进 title，输入框下方不再常驻提示文字
const statusBoardInputTitle = computed(() => {
  const base = '顶栏右上角「📊 监测面板」入口的访问地址（新页签打开）；仅支持 http / https 地址，省略协议按 https 补全。';
  if (statusBoardInput.value.trim()) {
    return `当前使用自定义地址；留空保存将回退为接收端 PHP URL 同目录的 index.html。\n${base}`;
  }
  if (statusBoardDefaultPreview.value) {
    return `留空默认使用接收端 PHP URL 同目录的 index.html：${statusBoardDefaultPreview.value}\n${base}`;
  }
  return `留空且无有效接收端 PHP URL 时不显示顶栏入口；填写有效的接收端 URL 后默认打开其同目录的 index.html。\n${base}`;
});

// ---- ⚙️ 节点在线探测轮询（开关+周期；任务维护在任务中心页脚、云同步在 WebDAV 登录弹窗配调） ----
// 初始值从 daemon 单例读取（其 start() 前已与 localStorage 对账）；开门时保存一次即生效
const POLL_MINUTE_OPTIONS = [1, 2, 3, 5, 10, 15, 30, 60];
const pollProbeEnabled = ref(true);
const pollProbeIntervalMin = ref(10);
const hydratePollPrefs = () => {
  const p: PollPrefs = taskDaemon.getPollPrefs();
  pollProbeEnabled.value = p.probeEnabled;
  pollProbeIntervalMin.value = p.probeIntervalMin;
};

// ---- 中转代理探针检测（探测原语统一走 lib/proxy-health，本组件只负责 UI 状态） ----
const checkAllDomains = () => {
  // 💡 进入设置页面时豁免冷却：中转可能已启用但尚未保存生效（localStorage 仍为旧值），
  // 因此进入页面一律真实探测表单内域名（可含未保存项），让用户在保存前就能看到每个中转的可用状态；
  // 探测结果仅更新本页 UI，不回写 healthyDomains 绿灯池
  probeDomains(proxyDomains.value, {
    onResult: (domain, alive) => {
      domainStatuses.value[domain] = alive ? 'available' : 'unavailable';
    }
  });
};
const addProxyDomain = () => { //
  let url = newDomainInput.value.trim(); //
  if (!url) return; //
  if (!url.startsWith('https://')) { showToast('中转连接域名必须以 https:// 开头！', 'info'); return; } //
  url = url.replace(/\/+$/, ''); //
  if (proxyDomains.value.includes(url)) { showToast('请勿重复添加。', 'info'); return; } //
  proxyDomains.value.push(url); //
  newDomainInput.value = ''; //
  // 💡 设置页内同样豁免门禁：开关已打开但尚未保存时也要即时探测出可用状态
  domainStatuses.value[url] = 'checking';
  probeDomains([url], {
    onResult: (domain, alive) => {
      domainStatuses.value[domain] = alive ? 'available' : 'unavailable';
    }
  }); //
}; //
const removeProxyDomain = (d: string) => { proxyDomains.value = proxyDomains.value.filter(x => x !== d); delete domainStatuses.value[d]; }; //


// ---- 💡 💡 💡 核心资产数据剥离提取与同步函数 (精简无 Bug 终极版) ----
const triggerStatusPageUpload = async (url: string, token: string) => {
  try {
    // 1. 取当前时刻的资产名录（useNodes 模块级单例内存态，单一数据源）
    const { nodes } = useNodes();

    // 🔒【安保核心】：严格隔离提取非敏感字段（id/名称/有效域名/路由策略），彻底熔断密钥泄漏
    // （口径统一走 statusPageNodeSummary：🧭 relayMode 仅对不跟随全局的节点携带，供监控站选路）
    const cleanNodes = nodes.value.map(statusPageNodeSummary); //

    // 💡 ✨【核心优化】：彻底移除多余的 local 变量和对全局状态产生副作用的 localStorage 覆写块。
    // 直接组装大信封，proxies 刚性绑定组件原生、处于最新状态的 proxyDomains.value 即可！
    const bigEnvelope = {
      nodes: cleanNodes,
      proxies: proxyDomains.value // 🎯 直接使用原装响应式数据，既安全又干净
    };

    await AgentClient.uploadStatusPage(url, token, bigEnvelope);
    return true; //
  } catch (e) { //
    console.error('[Status Page Sync] 资产上报发布管道破裂失败:', e); //
    return false; //
  } //
};

const handleManualStatusUpload = async () => { //
  if (!statusPageUrl.value.trim()) return; //
  statusPageSyncStatus.value = 'syncing'; //
  
  const success = await triggerStatusPageUpload(statusPageUrl.value.trim(), statusPageToken.value.trim()); //
  if (success) { //
    statusPageSyncStatus.value = 'success'; //
    showToast('监控状态页面数据同步成功！', 'success'); //
  } else { //
    statusPageSyncStatus.value = 'error'; //
    showToast('同步失败，请检查接收端 URL 或 Token', 'error'); //
  } //
}; //

// 💡 弹窗打开一体化初始化加载器
watch(() => props.visible, (val) => { //
  if (val) { //
    globalForm.value = { //
      ecdsaPrivateKey: props.globalConfig.ecdsaPrivateKey || '', //
      ecdsaPublicKey: props.globalConfig.ecdsaPublicKey || '', //
      eciesPrivateKey: props.globalConfig.eciesPrivateKey || '', //
      eciesPublicKey: props.globalConfig.eciesPublicKey || '', //
    }; //
    globalErrors.value = { ecdsa: '', ecies: '' }; //
    customStyle.value = localStorage.getItem('kisama_custom_style') || ''; //
    customScript.value = localStorage.getItem('kisama_custom_script') || ''; //
    //
      // 读取中转配置（统一走 proxy-health 的共享读取器）
    try { //
      const parsed = readProxyConfig(); //
      if (parsed) { //
        proxyDomains.value = Array.isArray(parsed.domains) ? parsed.domains : []; //
        // 🛡️ 站点池为空时禁止处于启用态（历史脏数据归一化），必须先录入站点
        proxyEnabled.value = !!parsed.enabled && proxyDomains.value.length > 0; //
      } else { proxyEnabled.value = false; proxyDomains.value = []; } //
    } catch { proxyEnabled.value = false; proxyDomains.value = []; } //
    domainStatuses.value = {}; //
    checkAllDomains(); //
 //
    // 读取并恢复监控状态页面缓存配置
    try { //
      const statusRaw = localStorage.getItem('kisama_status_page_config'); //
      if (statusRaw) { //
        const parsed = JSON.parse(statusRaw); //
        statusPageEnabled.value = !!parsed.enabled; //
        statusPageUrl.value = parsed.url || ''; //
        statusPageToken.value = parsed.token || ''; //
      } else { statusPageEnabled.value = false; statusPageUrl.value = ''; statusPageToken.value = ''; } //
    } catch { statusPageEnabled.value = false; statusPageUrl.value = ''; statusPageToken.value = ''; } //
    statusPageSyncStatus.value = 'idle'; //
    // ⚙️ 读取后台轮询可调参数（daemon 单例已在启动时与 localStorage 对账）
    hydratePollPrefs();
    // 📊 监测面板关联地址草稿：回显当前已生效值
    statusBoardInput.value = statusBoardUrl.value;
    statusBoardError.value = '';
  } //
}); //

// ---- 密钥核心方法 ----
const handleGenerateAllKeys = async () => { //
  if (!(await confirmDialog({ title: '生成新密钥对', message: '确定要生成新的密钥对吗？生成后旧密钥将失效，已部署的探针需要同步更新公钥。', danger: true }))) return; //
  isGenerating.value = true; //
  try { //
    const { generateProxyKeys } = await loadKeyLib();
    const keys = await generateProxyKeys(); //
    globalForm.value = { ecdsaPrivateKey: keys.controlEcdsaPrivate, ecdsaPublicKey: keys.agentEcdsaPublic, eciesPrivateKey: keys.controlEciesPrivate, eciesPublicKey: keys.agentEciesPublic }; //
    showToast('密钥已成功生成', 'success'); //
  } catch (err: any) { showToast('生成失败: ' + err.message, 'error'); } finally { isGenerating.value = false; } //
}; //
 //
const downloadSingleFile = (content: string, fileName: string) => { //
  if (!content) return showToast('内容为空', 'error'); //
  const blob = new Blob([content], { type: 'text/plain' }); //
  const url = URL.createObjectURL(blob); //
  const a = document.createElement('a'); a.href = url; a.download = fileName; a.click(); URL.revokeObjectURL(url); //
}; //
 //
const handleDownloadBundle = async () => { //
  const { ecdsaPublicKey, eciesPublicKey } = globalForm.value; //
  if (!ecdsaPublicKey || !eciesPublicKey) return showToast('未找到已生成的公钥', 'error'); //
  const { strToU8, zip } = await import('fflate');
  zip({ "agent_ecdsa_pub.pem": strToU8(ecdsaPublicKey), "agent_ecies_pub.b64": strToU8(eciesPublicKey) }, (err, data) => { //
    if (err) return showToast('打包失败', 'error'); //
    const url = URL.createObjectURL(new Blob([data as any], { type: 'application/zip' })); //
    const a = document.createElement('a'); a.href = url; a.download = 'agent_keys.zip'; a.click(); URL.revokeObjectURL(url); //
    showToast('配置包已导出', 'success'); //
  }); //
}; //

// ---- 全局统一大保存 ----
const handleSaveSettings = () => { //
  // 🔒 密钥净化：先清洗多余换行符/空白，再校验与落盘，防止粘贴时混入的换行破坏格式
  if (globalForm.value.ecdsaPrivateKey) {
    globalForm.value.ecdsaPrivateKey = sanitizeKeyInput(globalForm.value.ecdsaPrivateKey, 'ecdsa');
  }
  if (globalForm.value.eciesPrivateKey) {
    globalForm.value.eciesPrivateKey = sanitizeKeyInput(globalForm.value.eciesPrivateKey, 'ecies');
  }
  if (globalForm.value.ecdsaPublicKey) {
    globalForm.value.ecdsaPublicKey = sanitizeKeyInput(globalForm.value.ecdsaPublicKey, 'ecdsa');
  }
  if (globalForm.value.eciesPublicKey) {
    globalForm.value.eciesPublicKey = globalForm.value.eciesPublicKey.trim().replace(/\s+/g, '');
  }
  if (globalForm.value.ecdsaPrivateKey) { //
    const res = validatePemKey(globalForm.value.ecdsaPrivateKey, 'ecdsa'); //
    if (!res.valid) { globalErrors.value.ecdsa = res.error || '无效私钥'; activeTab.value = 'keys'; return; } //
  } //
  if (globalForm.value.eciesPrivateKey) { //
    const res = validatePemKey(globalForm.value.eciesPrivateKey, 'ecies'); //
    if (!res.valid) { globalErrors.value.ecies = res.error || '无效私钥'; activeTab.value = 'keys'; return; } //
  } //

  // 🚫 站点池门禁：开启中转模式的前提是至少录入了一个中转站点
  if (proxyEnabled.value && proxyDomains.value.length === 0) {
    showToast('🚫 中转站点池为空：请先在「通用设置」中录入至少一个中转站点，再开启全局中转！', 'error');
    activeTab.value = 'general';
    return;
  }

  // 🎯 【最高优先级门禁】：仅当用户正停留在「通用设置」页时，才被探针检测阻挡；
  // 其它页面保存时不因后台测速而卡住（健康池为空时保存逻辑会自动平滑降级回全量池）
  const hasChecking = activeTab.value === 'general' &&
    proxyDomains.value.some(d => domainStatuses.value[d] === 'checking');
  if (hasChecking) {
    showToast('⏳ 探针仍在密集检测中，请稍等 1~2 秒状态刷新后再点击保存！', 'info');
    return; // 刚性熔断，直接返回
  }

  // 🔗 监测面板地址门禁：填了但归一化不出合法 http(s) 地址时拦下保存并回显，
  // 避免静默丢弃用户输入（留空 = 默认回退接收端 PHP URL 同目录 index.html；省略协议的合法地址保存时按 https 补全）
  if (statusBoardInput.value.trim() && !normalizeStatusBoardUrl(statusBoardInput.value)) {
    statusBoardError.value = '地址无效：需为 http:// 或 https:// 的完整地址（省略协议将按 https 补全）';
    activeTab.value = 'general';
    showToast('🚫 监测面板地址无效：仅支持 http:// 或 https:// 地址', 'error');
    return;
  }

  // 走到这里，说明全部站点的状态都尘埃落定了（要么 available，要么 unavailable）
  const activeHealthyDomains = proxyDomains.value.filter(
    domain => domainStatuses.value[domain] === 'available'
  );

  // 1. 持久化中转配置到 LocalStorage
  localStorage.setItem('kisama_proxy_config', JSON.stringify({ 
    enabled: proxyEnabled.value, 
    allSites: proxyAllSites.value, 
    domains: proxyDomains.value,
    // 如果全灭，平滑降级回全量池
    healthyDomains: activeHealthyDomains.length > 0 ? activeHealthyDomains : proxyDomains.value
  }));

  // 2. 持久化状态监控发布站点设置到 LocalStorage
  localStorage.setItem('kisama_status_page_config', JSON.stringify({ //
    enabled: statusPageEnabled.value, //
    url: statusPageUrl.value.trim(), //
    token: statusPageToken.value.trim() //
  })); //

  // 2.6 🔗 监测面板关联地址落盘（归一化；空值＝回退接收端 PHP URL 同目录 index.html，两者皆空才移除入口）
  saveStatusBoardUrl(statusBoardInput.value, statusPageUrl.value.trim());

  // 2.5 ⚙️ 应用「节点在线探测轮询」开关与周期：task-daemon 负责钳制/落盘/重启
  // 受影响循环并即时生效；键为设备本地运行态（不随备份漫游），不触发云同步。
  // 云同步/任务维护的字段不在此触碰（partial 合并，留由各自管辖入口写入）
  taskDaemon.applyPollPrefs({
    probeEnabled: pollProbeEnabled.value,
    probeIntervalMin: pollProbeIntervalMin.value,
  });

  // 3.【大联动】：由于中转代理的落盘行为发生在上方的第 1 步，此时 triggerStatusPageUpload 会完美抓取到最新修改后的中转池数据并合并上报！
  if (statusPageEnabled.value && statusPageUrl.value.trim()) { //
    triggerStatusPageUpload(statusPageUrl.value.trim(), statusPageToken.value.trim()); //
  } //

  const configPayload = { //
    ecdsaPrivateKey: globalForm.value.ecdsaPrivateKey || undefined, //
    ecdsaPublicKey: globalForm.value.ecdsaPublicKey || undefined, //
    eciesPrivateKey: globalForm.value.eciesPrivateKey || undefined, //
    eciesPublicKey: globalForm.value.eciesPublicKey || undefined //
  }; //
  emit('save', { config: configPayload, customStyle: customStyle.value, customScript: customScript.value }); //
  emit('update:visible', false); //
}; //


// 💡 ✨【核心新增】：监听手动填入的 ECDSA 私钥，合法时自动反向衍生公钥
// 💡 300ms 防抖 + 代序号防乱序：粘贴长 PEM/连续输入时每击键跑一次 WebCrypto 派生太重，
//    且异步回写可能晚于后续输入落地（旧结果覆盖新结果）
let ecdsaDeriveSeq = 0;
let ecdsaDeriveTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => globalForm.value.ecdsaPrivateKey, (newVal) => {
  globalErrors.value.ecdsa = '';
  const trimmed = newVal ? sanitizeKeyInput(newVal, 'ecdsa') : '';
  // 🔒 反向回写：把粘贴时混入的多余换行符/空白清理掉，保证显示与落盘完全一致
  if (newVal && newVal !== trimmed) globalForm.value.ecdsaPrivateKey = trimmed;

  if (!trimmed) {
    globalForm.value.ecdsaPublicKey = '';
    return;
  }

  // 校验 PEM 格式合法性（同步轻量校验不防抖，错误即时反馈）
  const res = validatePemKey(trimmed, 'ecdsa');
  if (!res.valid) {
    globalForm.value.ecdsaPublicKey = '';
    return;
  }

  if (ecdsaDeriveTimer) clearTimeout(ecdsaDeriveTimer);
  const seq = ++ecdsaDeriveSeq;
  ecdsaDeriveTimer = setTimeout(async () => {
    ecdsaDeriveTimer = null;
    if (seq !== ecdsaDeriveSeq) return;
    try {
      // 像素级对齐：调用底层密码学引擎，从私钥中流式提取出公钥
      const { deriveEcdsaPublicKey } = await loadKeyLib();
      const pub = await deriveEcdsaPublicKey(trimmed);
      if (seq !== ecdsaDeriveSeq) return; // 防抖窗口内有更新的输入，丢弃过期结果
      globalForm.value.ecdsaPublicKey = pub;
    } catch (err: any) {
      if (seq !== ecdsaDeriveSeq) return;
      globalErrors.value.ecdsa = '公钥衍生失败: ' + err.message;
    }
  }, 300);
});

// 💡 ✨【核心新增】：监听手动填入的 ECIES 私钥，合法时自动反向衍生公钥（同 ECDSA：防抖 + 代序号）
let eciesDeriveSeq = 0;
let eciesDeriveTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => globalForm.value.eciesPrivateKey, (newVal) => {
  globalErrors.value.ecies = '';
  const trimmed = newVal ? sanitizeKeyInput(newVal, 'ecies') : '';
  // 🔒 反向回写：剔除粘贴时混入的空格/换行等无关空白，保证 64 位 hex 纯净
  if (newVal && newVal !== trimmed) globalForm.value.eciesPrivateKey = trimmed;

  if (!trimmed) {
    globalForm.value.eciesPublicKey = '';
    return;
  }

  // 校验 Hex 格式合法性（同步轻量校验不防抖，错误即时反馈）
  const res = validatePemKey(trimmed, 'ecies');
  if (!res.valid) {
    globalForm.value.eciesPublicKey = '';
    return;
  }

  if (eciesDeriveTimer) clearTimeout(eciesDeriveTimer);
  const seq = ++eciesDeriveSeq;
  eciesDeriveTimer = setTimeout(async () => {
    eciesDeriveTimer = null;
    if (seq !== eciesDeriveSeq) return;
    try {
      // 像素级对齐：调用底层密码学引擎，从 32 字节 Hex 中换算出压缩公钥 Base64
      const { deriveEciesPublicKey } = await loadKeyLib();
      const pub = await deriveEciesPublicKey(trimmed);
      if (seq !== eciesDeriveSeq) return;
      globalForm.value.eciesPublicKey = pub;
    } catch (err: any) {
      if (seq !== eciesDeriveSeq) return;
      globalErrors.value.ecies = '公钥衍生失败: ' + err.message;
    }
  }, 300);
});
</script>

<template>
  <Transition name="modal">
    <div v-if="visible" class="modal-overlay" @click.self="emit('update:visible', false)">
      <div class="modal-content" :class="{ 'editor-mode': activeTab === 'styles' || activeTab === 'scripts' }" style="max-width: 720px;">
        
        <div class="modal-header-tabs">
          <div class="tabs-nav">
              <button class="tab-btn" data-ai-id="ai-setting-tab-keys" :class="{ active: activeTab === 'keys' }" @click="activeTab = 'keys'">🔐 密钥设置</button>
              <button class="tab-btn" data-ai-id="ai-setting-tab-general" :class="{ active: activeTab === 'general' }" @click="activeTab = 'general'">⚙️ 通用设置</button>
              <button class="tab-btn" data-ai-id="ai-setting-tab-styles" :class="{ active: activeTab === 'styles' }" @click="activeTab = 'styles'">🎨 样式美化</button>
              <button class="tab-btn" data-ai-id="ai-setting-tab-scripts" :class="{ active: activeTab === 'scripts' }" @click="activeTab = 'scripts'">⚡ 脚本注入</button>
          </div>
          <!-- 📱 桌面通用：关闭按钮固定 tabs 行右端（此前设置弹窗只能点遮罩关闭） -->
          <button class="setting-close-btn" data-ai-id="ai-setting-close" title="关闭设置" @click="emit('update:visible', false)">✕</button>
        </div>

        <div class="modal-body">
          <div v-if="activeTab === 'keys'" class="tab-pane keys-pane animate-fade">
            <div class="quick-header">
              <span class="hint">全局默认连接及加密私钥（手动填入或向导生成）</span>
              <button class="btn secondary btn-sm" @click="handleGenerateAllKeys" :disabled="isGenerating">🪄 重新生成</button>
            </div>
            <div class="quick-actions" v-if="globalForm.ecdsaPublicKey && globalForm.eciesPublicKey">
              <span>📦 代理端配置包:</span>
              <button class="btn primary btn-sm" @click="handleDownloadBundle">📥 下载 keys.zip</button>
            </div>
            <div class="grid-form">
              <div class="form-section">
                <h4>🔐 签名认证 (ECDSA P-256)</h4>
                <div class="form-group">
                  <label>控制端私钥</label>
                  <textarea v-model="globalForm.ecdsaPrivateKey" data-ai-id="ai-setting-ecdsa-priv" class="key-input" :class="{'input-error': globalErrors.ecdsa}" rows="2" placeholder="64 位 hex 短格式（粘贴 PKCS#8 PEM 自动转换）"></textarea>
                  <p v-if="globalErrors.ecdsa" class="error-message">{{ globalErrors.ecdsa }}</p>
                </div>
                <div class="toggle-link" v-if="globalForm.ecdsaPublicKey" @click="showEcdsaPub = !showEcdsaPub">{{ showEcdsaPub ? '▼ 收起代理端公钥' : '▶ 显示代理端公钥' }}</div>
                <div class="form-group" v-show="globalForm.ecdsaPublicKey && showEcdsaPub">
                  <div class="label-with-action">
                    <label>代理端公钥 (agent_ecdsa_pub.pem)</label>
                    <a @click="downloadSingleFile(globalForm.ecdsaPublicKey, 'agent_ecdsa_pub.pem')" class="download-link">下载文件</a>
                  </div>
                  <textarea :value="globalForm.ecdsaPublicKey" readonly rows="3" class="readonly-input"></textarea>
                </div>
              </div>
              <hr class="divider" />
              <div class="form-section">
                <h4>📦 数据加密 (ECIES secp256k1)</h4>
                <div class="form-group">
                  <label>控制端私钥</label>
                  <textarea v-model="globalForm.eciesPrivateKey" data-ai-id="ai-setting-ecies-priv" class="key-input key-input-short" :class="{'input-error': globalErrors.ecies}" rows="2" placeholder="32字节 Hex 字符串"></textarea>
                  <p v-if="globalErrors.ecies" class="error-message">{{ globalErrors.ecies }}</p>
                </div>
                <div class="toggle-link" v-if="globalForm.eciesPublicKey" @click="showEciesPub = !showEciesPub">{{ showEciesPub ? '▼ 收起代理端公钥' : '▶ 显示代理端公钥' }}</div>
                <div class="form-group" v-show="globalForm.eciesPublicKey && showEciesPub">
                  <div class="label-with-action">
                    <label>代理端公钥 (agent_ecies_pub.b64)</label>
                    <a @click="downloadSingleFile(globalForm.eciesPublicKey, 'agent_ecies_pub.b64')" class="download-link">下载文件</a>
                  </div>
                  <textarea :value="globalForm.eciesPublicKey" readonly rows="2" class="readonly-input"></textarea>
                </div>
              </div>
            </div>
          </div>

          <div v-if="activeTab === 'general'" class="tab-pane animate-fade">
            <div class="form-section">
              <h4>⚙️ 全局网络中转配置</h4>
              <div class="form-group checkbox-group" style="background:var(--card); padding:12px 14px; border-radius:12px; border:1px solid var(--border)">
                <label class="checkbox-label" style="display:flex; align-items:center; gap:10px; cursor:pointer;" title="提示：主要用于绕过浏览器的安全策略拦截，并解决节点在内部网络下“连不上外网自己”的奇特现象。当控制端是 HTTPS 时，浏览器严禁直接勾连明文的 HTTP 节点；同时中转机制还能充当外部桥梁，帮那些被内网路由困住的节点从外网顺利“跨越”访问到自身，保障 100% 互通。💡 需要单独控制某个节点（如证书无效的 HTTPS 节点）时，可在该节点的「高级设置 → 网络中转模式」中强制中转或强制直连，不受本全局开关限制。">
                  <input type="checkbox" v-model="proxyEnabled" style="width:18px; height:18px; accent-color:var(--primary)" />
                  <span class="checkbox-text" style="font-size:0.95rem; font-weight:600;">启动全局中转连接域名功能</span>
                </label>
                <p v-if="proxyEnabled && proxyDomains.length === 0" class="hint" style="margin:8px 0 0;">⚠️ 当前中转站点池为空：请在下方录入至少一个中转站点，否则保存时将被拦截。</p>
              </div>

              <div v-if="proxyEnabled" class="form-group checkbox-group" style="background:var(--card); padding:10px 14px; margin-top:-12px; margin-left: 24px; border-radius:10px; border:1px solid var(--border)">
                <label class="checkbox-label" style="display:flex; align-items:center; gap:10px; cursor:pointer;">
                  <input type="checkbox" v-model="proxyAllSites" style="width:16px; height:16px; accent-color:var(--primary)" />
                  <span class="checkbox-text" style="font-size:0.88rem; font-weight:500; color:var(--text);">中转全部站点（包括https节点，不包括php反代节点）</span>
                </label>
              </div>
              <div v-if="proxyEnabled" class="proxy-settings-box" style="margin-top:16px; background:var(--surface-2); padding:16px; border-radius:14px; border:1px solid var(--border)">
                <div class="form-group" style="margin-bottom:16px;">
                  <label style="font-weight:600; font-size:0.85rem; color:var(--text-soft); margin-bottom:6px;">新增中转站点 (必须以 https:// 开头)</label>
                  <div style="display:flex; gap:10px;">
                    <input v-model="newDomainInput" type="text" data-ai-id="ai-setting-proxy-input" placeholder="https://proxy.example.com" style="flex:1; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--btn-bg); color:var(--text);" @keydown.enter.prevent="addProxyDomain" />
                    <button type="button" class="btn primary btn-sm" data-ai-id="ai-setting-proxy-add" style="border-radius:8px;" @click="addProxyDomain">➕ 添加</button>
                  </div>
                </div>
                <div class="proxy-list-wrapper">
                  <label style="font-weight:600; font-size:0.85rem; color:var(--text-soft); display:block; margin-bottom:8px;">中转站点池及探针情况</label>
                  <div v-if="proxyDomains.length === 0" style="text-align:center; padding:16px; color:var(--muted); font-size:0.85rem;">暂无站点，请在上方录入</div>
                  <div v-else style="display:flex; flex-direction:column; gap:8px;">
                    <div v-for="domain in proxyDomains" :key="domain" style="display:flex; align-items:center; justify-content:between; background:var(--btn-bg); padding:10px 14px; border-radius:8px; border:1px solid var(--border)">
                      <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:0;">
                        <span style="width:8px; height:8px; border-radius:50%; display:inline-block; flex-shrink:0;" :style="{ backgroundColor: domainStatuses[domain] === 'available' ? '#10b981' : domainStatuses[domain] === 'unavailable' ? '#ef4444' : '#f59e0b' }"></span>
                        <span style="font-size:0.8rem; font-weight:700; min-width:64px; flex-shrink:0;">{{ domainStatuses[domain] === 'available' ? '🟢 可用' : domainStatuses[domain] === 'unavailable' ? '🔴 离线' : '🟡 检测中' }}</span>
                        <code style="font-family:monospace; color:var(--text-soft); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">{{ domain }}</code>
                      </div>
                      <button type="button" style="background:none; border:none; color:var(--muted); font-size:1rem; cursor:pointer; padding:2px 6px;" @click="removeProxyDomain(domain)">✕</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <hr class="divider" />
            <div class="form-section">
              <h4 title="配置节点资产状态监控发布，以及顶栏右上角「📊 监测面板」返回入口（监测面板地址留空时默认使用接收端 PHP URL 同目录的 index.html）">📊 全局状态监控页面发布设置</h4>
              <div class="form-group checkbox-group" style="background:var(--card); padding:12px 14px; border-radius:12px; border:1px solid var(--border)">
                <label class="checkbox-label" style="display:flex; align-items:center; gap:10px; cursor:pointer;" title="启用后，可将当前控制端管理的节点资产名录（仅提取 ID、名称和域名）安全推送到外部的 PHP 接收端，用于在公共或私有状态面板上进行无感展示。">
                  <input type="checkbox" v-model="statusPageEnabled" style="width:18px; height:18px; accent-color:var(--primary)" />
                  <span class="checkbox-text" style="font-size:0.95rem; font-weight:600;">启动资产状态监控自动同步发布</span>
                </label>
              </div>

              <div v-if="statusPageEnabled" class="proxy-settings-box" style="margin-top:16px; background:var(--surface-2); padding:16px; border-radius:14px; border:1px solid var(--border)">
                <div class="form-group" style="margin-bottom:12px;">
                  <label style="font-weight:600; font-size:0.85rem; color:var(--text-soft); margin-bottom:6px;">接收端 PHP URL</label>
                  <input v-model="statusPageUrl" type="text" placeholder="https://status.yourdomain.com/receiver.php" style="width:100%; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--btn-bg); color:var(--text);" />
                </div>

                <div class="form-group" style="margin-bottom:16px;">
                  <label style="font-weight:600; font-size:0.85rem; color:var(--text-soft); margin-bottom:6px;">认证密钥 (Token)</label>
                  <input v-model="statusPageToken" type="password" placeholder="请输入在 PHP 端预设的鉴权验证密钥" style="width:100%; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--btn-bg); color:var(--text);" />
                </div>

                <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;">
                  <span style="font-size:0.8rem; font-weight:600;" :style="{ color: statusPageSyncStatus === 'success' ? 'var(--chip-online-text)' : statusPageSyncStatus === 'error' ? 'var(--chip-error-text)' : '#dd6b20' }">
                    {{ statusPageSyncStatus === 'syncing' ? '🔄 正在建立连接并同步发布...' : statusPageSyncStatus === 'success' ? '✅ 资产名录配置包同步发布成功！' : statusPageSyncStatus === 'error' ? '❌ 同步失败，请检查网路连接或 Token 密钥' : '💤 等待手动或保存时自动触发同步' }}
                  </span>
                  <button type="button" class="btn secondary btn-sm" style="border-radius:8px;" :disabled="statusPageSyncStatus === 'syncing' || !statusPageUrl" @click="handleManualStatusUpload">🚀 立即同步</button>
                </div>
              </div>

              <div class="form-group" style="margin-top:16px; margin-bottom:0; background:var(--card); padding:12px 14px; border-radius:12px; border:1px solid var(--border)">
                <label for="setting-status-board-url" style="display:block; font-weight:600; font-size:0.85rem; color:var(--text-soft); margin-bottom:6px;">监测面板地址（可选）</label>
                <input
                  id="setting-status-board-url"
                  v-model="statusBoardInput"
                  type="text"
                  inputmode="url"
                  spellcheck="false"
                  autocapitalize="off"
                  data-ai-id="ai-setting-status-board-url"
                  :class="{ 'input-error': statusBoardError }"
                  :placeholder="statusBoardDefaultPreview || 'https://status.yourdomain.com/index.html'"
                  :title="statusBoardInputTitle"
                  style="width:100%; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--btn-bg); color:var(--text);"
                  @input="statusBoardError = ''"
                />
                <p v-if="statusBoardError" class="error-message">{{ statusBoardError }}</p>
              </div>
            </div>

            <hr class="divider" />
            <div class="form-section">
              <h4>🔄 节点在线探测轮询</h4>
              <div class="form-group checkbox-group poll-row" style="background:var(--card); padding:12px 14px; border-radius:12px; border:1px solid var(--border); display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
                <label class="checkbox-label" style="display:flex; align-items:center; gap:10px; cursor:pointer;" title="仅作用于后台自动轮询：手动刷新、任务保存推送不受影响；每台浏览器独立生效（不随备份/云同步漫游）；开启后逐节点核对 baseinfo 在线状态与隧道解析，上次成功探测不足周期的节点自动跳过；关闭后状态停留在本地缓存，可随时手动「🔄 全部同步」。">
                  <input type="checkbox" v-model="pollProbeEnabled" data-ai-id="ai-setting-poll-probe-toggle" style="width:18px; height:18px; accent-color:var(--primary)" />
                  <span class="checkbox-text" style="font-size:0.95rem; font-weight:600;">启用节点在线探测轮询</span>
                </label>
                <label style="display:flex; align-items:center; gap:6px; margin-left:auto;">
                  <span style="font-size:0.8rem; color:var(--muted);">周期</span>
                  <select v-model.number="pollProbeIntervalMin" data-ai-id="ai-setting-poll-probe-interval" :disabled="!pollProbeEnabled" style="padding:6px 10px; border-radius:8px; border:1px solid var(--border); background:var(--btn-bg); color:var(--text);">
                    <option v-for="m in POLL_MINUTE_OPTIONS" :key="`probe-${m}`" :value="m">每 {{ m }} 分钟</option>
                  </select>
                </label>
              </div>
            </div>
          </div>

          <div v-if="activeTab === 'styles'" class="tab-pane animate-fade">
            <div class="form-section">
              <h4>🎨 自定义注入 Style 代码</h4>
              <p class="hint" style="margin-bottom: 12px;">在下方编写 CSS 代码。保存后，样式会通过运行时 &lt;style&gt; 标签动态插入到页面中。</p>
              <div class="form-group">
                <div class="code-editor">
                  <div v-if="styleLines > 0" ref="styleGutter" class="line-gutter">{{ gutterText(styleLines) }}</div>
                  <textarea v-model="customStyle" rows="12" class="css-code-editor" data-ai-id="ai-setting-style-editor" placeholder="body { background: #f0f2f5 !important; }" spellcheck="false" wrap="off" @scroll="onEditorScroll($event, styleGutter)"></textarea>
                </div>
              </div>
            </div>
          </div>

          <div v-if="activeTab === 'scripts'" class="tab-pane animate-fade">
            <div class="form-section">
              <h4>⚡ 自定义注入 HTML / JavaScript 脚本</h4>
              <p class="hint" style="margin-bottom: 12px;">在下方编写 HTML 挂件或原生 JS 脚本。保存后系统会自动动态挂载并在后台静默运行。</p>
              <div class="form-group">
                <div class="code-editor">
                  <div v-if="scriptLines > 0" ref="scriptGutter" class="line-gutter">{{ gutterText(scriptLines) }}</div>
                  <textarea v-model="customScript" rows="12" class="script-code-editor" data-ai-id="ai-setting-script-editor" placeholder="<script>console.log('Loaded');</script>" spellcheck="false" wrap="off" @scroll="onEditorScroll($event, scriptGutter)"></textarea>
                </div>
              </div>
            </div>
          </div>
        </div>
       
        <div class="modal-footer">
          <button class="btn secondary" data-ai-id="ai-setting-cancel" @click="emit('update:visible', false)">取消</button>
          <button class="btn primary" data-ai-id="ai-setting-save" @click="handleSaveSettings">保存生效</button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.modal-header-tabs { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border); margin-bottom: 12px; padding-bottom: 4px; gap: 8px; }
/* 📱 窄屏 tab 溢出时横向滚动（隐藏滚动条，滑动即切换）；flex:1 占据剩余宽，让关闭按钮恒贴右端 */
.tabs-nav { display: flex; gap: 8px; min-width: 0; overflow-x: auto; scrollbar-width: none; flex: 1; }
.tabs-nav::-webkit-scrollbar { display: none; }
.tab-btn { padding: 10px 20px; background: transparent; border: none; font-size: 1.05rem; font-weight: 600; color: var(--muted); cursor: pointer; position: relative; transition: color 0.2s; white-space: nowrap; flex: none; }
.setting-close-btn {
  background: none;
  border: none;
  cursor: pointer;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
  font-size: 1.15rem;
  line-height: 1;
  flex-shrink: 0;
  transition: background-color 0.2s ease, color 0.2s ease;
}
.setting-close-btn:hover {
  background: var(--surface-3);
  color: var(--text);
}
@media (max-width: 768px) {
  .tab-btn { padding: 10px 14px; font-size: 0.95rem; }
  /* 📱 触控目标放大 */
  .setting-close-btn { width: 40px; height: 40px; }
  /* ⚙️ 后台轮询设置行：窄屏下开关与周期选择器独占一行，说明文字收纳在行尾 */
  .poll-row { align-items: flex-start; }
  .poll-row > label:nth-child(2) { margin-left: 0 !important; width: 100%; }
  .poll-row select { min-height: 36px; min-width: 148px; }
}
.poll-row select:disabled { opacity: 0.6; cursor: not-allowed; }
.tab-btn:hover { color: var(--text); }
.tab-btn.active { color: var(--primary); }
.tab-btn.active::after { content: ''; position: absolute; bottom: -5px; left: 0; width: 100%; height: 3px; background: var(--primary); border-radius: 2px; }
.quick-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
.code-editor { display: flex; align-items: stretch; overflow: hidden; }
.line-gutter { flex: none; box-sizing: border-box; padding: 16px 10px 16px 14px; text-align: right; color: var(--muted); background: var(--surface-3); border: 2px solid var(--border); border-right: none; border-radius: var(--radius-sm) 0 0 var(--radius-sm); font-family: 'SF Mono', 'Consolas', 'Menlo', monospace; font-size: 0.9rem; line-height: 1.6; white-space: pre; user-select: none; overflow: hidden; }
.css-code-editor, .script-code-editor { flex: 1; min-width: 0; font-family: 'SF Mono', 'Consolas', 'Menlo', monospace !important; background-color: var(--surface-2) !important; color: var(--text) !important; padding: 16px !important; border-radius: 0 var(--radius-sm) var(--radius-sm) 0 !important; border: 2px solid var(--border) !important; line-height: 1.6 !important; font-size: 0.9rem !important; resize: vertical; }
.css-code-editor::-webkit-scrollbar, .script-code-editor::-webkit-scrollbar { width: 8px; height: 8px; }
.css-code-editor::-webkit-scrollbar-thumb, .script-code-editor::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 10px; }
.css-code-editor::-webkit-scrollbar-track, .script-code-editor::-webkit-scrollbar-track { background: transparent; }
.css-code-editor::-webkit-scrollbar-corner, .script-code-editor::-webkit-scrollbar-corner { background: transparent; }
.animate-fade { animation: fadeIn 0.25s ease-in-out; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
/* 📌 非编辑器 tab：弹窗改为纵向 flex，正文区独立滚动，底部「取消 / 保存生效」固定在弹窗下沿不受滚动影响 */
.modal-content:not(.editor-mode) {
  display: flex;
  flex-direction: column;
  min-height: min(460px, 90vh);
  max-height: 90vh;
  overflow: hidden;
}
.modal-content:not(.editor-mode) .modal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 🔑 密钥页紧凑化：默认（公钥收起）时整页高度收敛，常规窗口高度下不出现滚动条 */
.keys-pane .grid-form { gap: 12px; }
.keys-pane .quick-actions { margin-bottom: 10px; }
.keys-pane .form-section h4 { margin-bottom: 8px; }
.keys-pane .form-group { margin-bottom: 8px; }
.keys-pane .form-group textarea { min-height: 0; padding: 10px 12px; }
.keys-pane textarea.key-input { min-height: 84px; }
.keys-pane textarea.key-input-short { min-height: 54px; }
.modal-footer { margin-top: 14px; padding-top: 10px; flex: none; }
/* 编辑器模式（样式美化/脚本注入 tab）：容器不滚动，编辑器填满剩余高度，滚动全部收敛到 textarea 内部（含横向），杜绝双滚动条 */
.modal-content.editor-mode { display: flex; flex-direction: column; height: min(82vh, 760px); overflow: hidden; }
.modal-content.editor-mode .modal-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.modal-content.editor-mode .tab-pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.modal-content.editor-mode .form-section { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.modal-content.editor-mode .form-group { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.modal-content.editor-mode .code-editor { flex: 1; min-height: 200px; }
.modal-content.editor-mode .css-code-editor, .modal-content.editor-mode .script-code-editor { height: 100%; resize: none; }
</style>