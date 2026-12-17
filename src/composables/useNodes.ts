// src/composables/useNodes.ts
import { ref, computed, watch, type Ref } from 'vue'; // ✨ 引入 watch 监听器
import { AgentClient, createClientForNode, effectiveNodeDomain, statusPageNodeSummary, type BaseInfo } from '../lib/agent-client';
import { isShzDomain, resolveShzTarget } from '../lib/shz-resolver';
import { clearNodeBackoff } from '../lib/node-backoff';
import { withRetry, mapWithConcurrency } from '../lib/retry';
import { probeProxyPoolHealth } from '../lib/proxy-health';
import { fetchIpMeta, fetchFlag, type IpType } from '../lib/check_iptype';
import type { AgentNode, NodeRelayMode } from '../types';
import { nodeStableSignature } from '../lib/node-stable';
import { tombstoneDeletionFor, type Tombstone } from '../lib/node-tombstone';
import { scheduleConfigSync } from '../lib/config-sync-scheduler';
import { useRecycleBin } from './useRecycleBin';

/**
 * 🚩 国旗状态统一入口：传入节点列表 ref，返回 Record<nodeId, flag> 响应式映射。
 * 💡 flag 与 ipType 均已持久化时直接复用节点自身情报，刷新后不再重复请求
 *    （未勾选「保留IP信息」时，同步链路每轮 force 重探会回写 node.flag，复用即最新值）；
 *    探测结果经由模块级缓存（check_iptype）在 Card/Table 两种视图间共享，
 *    由 NodeList 层调用一次后以 prop 下发，组件自身不再各自探测
 */
export function useFlagStatuses(nodes: Ref<AgentNode[]>) {
  const flagStatuses = ref<Record<string, string>>({});

  const updateAll = () => {
    nodes.value.forEach(async (node) => {
      // 💡 flag 与 ipType 均已持久化时复用节点自身情报：
      //    勾选「保留IP信息」本就不重探；未勾选时 syncNodeBaseInfo 每轮同步都会
      //    force 重探并回写 node.flag，此处复用即为最新值——若改走 fetchFlag
      //    会命中 flagCache 里的旧国旗，把同步刚刷新的 flag 又覆盖回旧值
      if (node.flag && node.ipType) {
        flagStatuses.value[node.id] = node.flag;
        return;
      }
      flagStatuses.value[node.id] = await fetchFlag(node.baseinfo?.ipv4 || '');
    });
  };

  // 💡 浅监听签名串：仅当节点集合/IP/已持久化 flag 真正变化时才全量刷新；
  //    deep:true 会让搜索框每敲一个字符、任一节点任何字段更新都触发全表调度
  watch(
    () => nodes.value
      .map(n => `${n.id}|${n.baseinfo?.ipv4 || ''}|${n.flag || ''}|${n.ipType || ''}`)
      .join('§'),
    updateAll,
    { immediate: true }
  );

  return { flagStatuses };
}

// 本地存储的 Key 声明
const STORAGE_KEY = 'agent_nodes_config';
const GLOBAL_CONFIG_KEY = 'agent_global_config';

// 💡 新增：筛选和排序的持久化 Key
const FILTER_STATUS_KEY = 'agent_filter_status';
const SORT_KEY_KEY = 'agent_sort_key';
const SORT_ORDER_KEY = 'agent_sort_order';
// 💡 1. 新增：视图模式的持久化 Key
const VIEW_MODE_KEY = 'agent_view_mode';

// 💡 2. 初始化视图状态：优先读缓存，默认为 'card'（卡片）
const viewMode = ref<'card' | 'table'>((localStorage.getItem(VIEW_MODE_KEY) as any) || 'table');

// 💡 3. 监听并自动存入 localStorage
// ☁️ 视图偏好也进同步包（extraStorage），用户切换后数秒内上云漫游到其他设备
watch(viewMode, (newVal) => {
  localStorage.setItem(VIEW_MODE_KEY, newVal);
  scheduleConfigSync('view-mode');
});

const nodes = ref<AgentNode[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

// ========================================================
// 1. ✨ 核心修改：初始化时从本地存储加载筛选排序状态
// ========================================================
const filterStatus = ref<'all' | 'online' | 'offline'>(
  (localStorage.getItem(FILTER_STATUS_KEY) as any) || 'all'
);
const sortKey = ref<'name' | 'ip' | 'createdAt'>(
  (localStorage.getItem(SORT_KEY_KEY) as any) || 'createdAt' // 默认建立时间
);

// 🏠 新增：刷新后是否保留各节点 ip 情报（ipType + 国旗 flag）的开关（默认保留）
const KEEP_IP_INFO_KEY = 'agent_keep_ip_info';
const keepIpInfo = ref<boolean>(
  localStorage.getItem(KEEP_IP_INFO_KEY) === null
    ? (localStorage.getItem('agent_keep_ip_type') === null ? true : localStorage.getItem('agent_keep_ip_type') === 'true')
    : localStorage.getItem(KEEP_IP_INFO_KEY) === 'true'
);
watch(keepIpInfo, (newVal) => {
  localStorage.setItem(KEEP_IP_INFO_KEY, newVal ? 'true' : 'false');
  // ☁️ 偏好键进同步包（extraStorage），用户切换后数秒内上云漫游
  scheduleConfigSync('keep-ip-info');
});
const sortOrder = ref<'asc' | 'desc'>(
  (localStorage.getItem(SORT_ORDER_KEY) as any) || 'desc'     // 默认倒序
);

// 🔍 新增：节点快捷搜索关键词（名称 / 域名 / IP）
const SEARCH_KEY = 'agent_search_query';
const searchQuery = ref(localStorage.getItem(SEARCH_KEY) || '');
// 💡 每击键同步写 localStorage 是同步 IO：尾沿防抖把连续输入合并为一次落盘
let _searchPersistTimer: ReturnType<typeof setTimeout> | null = null;
watch(searchQuery, (newVal) => {
  if (_searchPersistTimer) clearTimeout(_searchPersistTimer);
  _searchPersistTimer = setTimeout(() => {
    _searchPersistTimer = null;
    localStorage.setItem(SEARCH_KEY, newVal);
  }, 300);
});

// ========================================================
// 2. ✨ 新增：使用全局 watch 自动将状态同步到 localStorage
//    ☁️ 筛选/排序属于用户偏好（进同步包 extraStorage），变更数秒内上云；
//    searchQuery 是会话态（已移出同步包）明确不触发
// ========================================================
watch(filterStatus, (newVal) => {
  localStorage.setItem(FILTER_STATUS_KEY, newVal);
  scheduleConfigSync('filter-status');
});
watch(sortKey, (newVal) => {
  localStorage.setItem(SORT_KEY_KEY, newVal);
  scheduleConfigSync('sort-key');
});
watch(sortOrder, (newVal) => {
  localStorage.setItem(SORT_ORDER_KEY, newVal);
  scheduleConfigSync('sort-order');
});


interface GlobalConfig {
  ecdsaPrivateKey?: string;
  ecdsaPublicKey?: string;
  eciesPrivateKey?: string;
  eciesPublicKey?: string;
}

// 全局配置（模块级单例）
const globalConfig = ref<GlobalConfig>({});


function generateUUID(): string {
  const getByte = () => {
    if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) {
      return window.crypto.getRandomValues(new Uint8Array(1))[0];
    }
    return Math.floor(Math.random() * 256);
  };

  return (([1e7] as any) + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c: any) =>
    (c ^ (getByte() & (15 >> (c / 4)))).toString(16)
  );
}

function loadGlobalConfig() {
  try {
    const raw = localStorage.getItem(GLOBAL_CONFIG_KEY);
    globalConfig.value = raw ? JSON.parse(raw) : {};
  } catch {
    globalConfig.value = {};
  }
}

function saveGlobalConfig(config: GlobalConfig) {
  globalConfig.value = config;
  localStorage.setItem(GLOBAL_CONFIG_KEY, JSON.stringify(config));
  // ☁️ 全局密钥是同步配置的一部分 → 数秒内上云（云同步应用链路处于抑制窗口内）
  scheduleConfigSync('global-config');
}

// ========================================================
// 模块级持久化与状态页推送：useNodes() 会被组件、task-daemon、
// configsync 多处反复调用，这些逻辑只依赖模块级状态，统一收敛在此
// ========================================================

// 加载节点配置
const loadFromStorage = () => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const list: AgentNode[] = raw ? JSON.parse(raw) : [];
    // 🔄 启动归一化：上次会话遗留的「同步中」是探测中断的残影（如关页时
    //    flushPersist 恰好抓到探测中态），落库即离线——syncing 期间刷新按钮
    //    被禁用，不归一化用户将无法自救，UI 永久卡在「同步中」
    list.forEach((n) => {
      if (n.status === 'syncing') n.status = 'offline';
    });
    // 🏠 未勾选「保留IP信息」时：刷新后清空所有节点的 ipType 与国旗 flag，
    // 下次同步/渲染时重新走一体化探测接口获取
    if (!keepIpInfo.value) {
      list.forEach((n) => {
        delete n.ipType;
        delete n.flag;
      });
    }
    nodes.value = list;
  } catch (e) {
    console.error('Load config failed:', e);
    nodes.value = [];
  }
};

// 上次推送到状态页的节点快照（序列化后的 id+name+domain+relayMode 策略，用于判断是否真正有变更）
let _lastPushedSnapshot: string | null = null;

const autoPushToStatusPage = async () => {
  try {
    // 1. 检查状态页面配置是否开启
    const statusRaw = localStorage.getItem('kisama_status_page_config');
    if (!statusRaw) return;

    const parsed = JSON.parse(statusRaw);
    if (!parsed.enabled || !parsed.url) return;

    // 2. 提取当前资产快照（仅非敏感字段），与上次推送的快照比对（口径见 statusPageNodeSummary）
    // 🔄 domain 发布实际连接地址：shz 节点发解析出的隧道地址（未解析成功兜底发 shz.al 源域名）
    // 🧭 relayMode 仅对不跟随全局（force/direct）的节点携带，供监控站按字段选择路由
    const currentClean = nodes.value.map(statusPageNodeSummary);
    const currentSnapshot = JSON.stringify(currentClean);
    // 名称/域名/中转策略均无变化 → 无需重新发布
    if (currentSnapshot === _lastPushedSnapshot) return;

    // 3. 发送请求（统一走 AgentClient.uploadStatusPage：text/plain 简单请求绕过 CORS 预检）
    _lastPushedSnapshot = currentSnapshot;
    AgentClient.uploadStatusPage(parsed.url, parsed.token || '', currentClean)
      .then(() => {
        console.log('[Status Page] 资产名单发生变更，已全自动无感同步至监控站。');
      })
      .catch(e => {
        console.error('[Status Page] 自动发布由于网络原因在后台失败:', e);
      });

  } catch (e) {
    console.error('[Status Page] 自动发布解析异常:', e);
  }
};

// ---- 📊 监测面板（Kisama Infrastructure Status Board）关联地址：顶栏「📊 监测面板」返回入口的唯一数据源 ----
// statusBoardUrl 保存用户显式填写的地址；留空时默认回退为「接收端 PHP URL 同目录的 index.html」。
// 显式键不在 configsync 排除清单 → 随导出包 / 云端 kisama.json 的 extraStorage 漫游；
// 清空也落显式空串而非删键——extraStorage 恢复是"只写不删"，删键无法把「已清空」带到他机
const STATUS_BOARD_URL_KEY = 'kisama_status_board_url';
const STATUS_PAGE_CONFIG_KEY = 'kisama_status_page_config';

/** 地址归一化（入口最终落 <a href>，只认 http/https）：trim → 省略协议按 https 补全 → URL 解析失败 /
 *  协议非 http(s) / 无主机名一律返回 ''（javascript: 等伪协议在此拦下）。
 *  返回值取 URL 解析后的 href 而非原字符串：解析器会容忍并剥掉地址内嵌的换行/制表符，
 *  若回传原串，这类脏值就会原样落盘并进入 href——以解析结果为准才能保证"校验过的"与"写入的"是同一个值 */
export const normalizeStatusBoardUrl = (raw: unknown): string => {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    // 内嵌空白一律视为笔误：解析器虽能容忍，但几乎不可能是有意输入
    if (/\s/.test(text)) return '';
    return u.href;
  } catch {
    return '';
  }
};

/** 默认监测面板地址：取接收端 PHP URL 同目录的 index.html（如 https://host/sub/receiver.php → https://host/sub/index.html）。
 *  接收端 URL 归一化失败（空 / 非 http(s) / 含空白）时返回 ''，由调用方决定不显示入口 */
export const deriveStatusBoardUrl = (receiverUrl: unknown): string => {
  const normalized = normalizeStatusBoardUrl(receiverUrl);
  if (!normalized) return '';
  try {
    return new URL('index.html', normalized).href;
  } catch {
    return '';
  }
};

const readStatusBoardUrl = () => normalizeStatusBoardUrl(localStorage.getItem(STATUS_BOARD_URL_KEY));
const readStatusPageReceiverUrl = (): string => {
  try {
    const parsed = JSON.parse(localStorage.getItem(STATUS_PAGE_CONFIG_KEY) || 'null');
    return typeof parsed?.url === 'string' ? parsed.url.trim() : '';
  } catch {
    return '';
  }
};
const statusBoardUrl = ref(readStatusBoardUrl());
// 接收端 URL 是默认回退地址的来源：冗余一份响应式镜像，保存/备份还原后即时刷新顶栏入口
const statusPageReceiverUrl = ref(readStatusPageReceiverUrl());
const statusBoardFallbackUrl = computed(() => deriveStatusBoardUrl(statusPageReceiverUrl.value));
// 顶栏入口真正消费的生效地址：显式设置优先，留空时回退接收端同目录 index.html
const statusBoardEffectiveUrl = computed(() => statusBoardUrl.value || statusBoardFallbackUrl.value);

// 写入点只有设置弹窗「保存生效」：归一化后落盘，顶栏入口即时跟随
const saveStatusBoardUrl = (raw: string, receiverUrl?: string): string => {
  if (receiverUrl !== undefined) statusPageReceiverUrl.value = receiverUrl.trim();
  statusBoardUrl.value = normalizeStatusBoardUrl(raw);
  localStorage.setItem(STATUS_BOARD_URL_KEY, statusBoardUrl.value);
  // ☁️ 用户配置意图 → 数秒内上云（与设置大保存的 'global-settings' 触发同簇，防抖合并为一轮）
  scheduleConfigSync('status-board-url');
  return statusBoardUrl.value;
};
// 备份包 / 云端配置应用后从落盘结果重读（applyFullBackupBundle 直写 localStorage，不经 saveStatusBoardUrl）
const reloadStatusBoardUrl = () => {
  statusBoardUrl.value = readStatusBoardUrl();
  statusPageReceiverUrl.value = readStatusPageReceiverUrl();
};
// 批量同步时抑制自动推送的标志
let _suppressStatusPage = false;

// 💡 落盘防抖：一轮「全部同步」会产生 2N+1 次 updateNode，每次整表
//    JSON.stringify 同步阻塞主线程；尾沿防抖把高频写合并为一次落盘
let _persistTimer: ReturnType<typeof setTimeout> | null = null;

const persistNodes = () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(nodes.value));
  } catch (e) {
    console.error('Persist nodes failed:', e);
  }
};

const schedulePersist = () => {
  if (_persistTimer) clearTimeout(_persistTimer);
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    persistNodes();
  }, 300);
};

// 防抖窗口内强制立即落盘（页面隐藏/关闭、批量导入完成等关键节点调用）
const flushPersist = () => {
  if (_persistTimer) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
    persistNodes();
  }
};

// 页面隐藏/关闭前强制落盘，防止防抖窗口内的变更丢失
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersist();
  });
  window.addEventListener('beforeunload', flushPersist);
}

// 核心落盘保存函数（防抖合并写；状态页推送仍即时做快照去重判断）
const saveToStorage = () => {
  schedulePersist();
  // 批量同步期间不触发，由 syncAllNodes 统一在结束后推送
  if (!_suppressStatusPage) {
    autoPushToStatusPage();
  }
};

// 模块级一次性初始化（原先放在 useNodes() 函数体内，每次调用都会
// 整体替换 nodes.value，导致守护进程每 5-10 分钟触发一次全页面无意义重渲染）
loadFromStorage();
loadGlobalConfig();

export function useNodes() {

  // 🗄️ 回收站（模块级单例，直接解构其操作函数）
  const { moveToRecycleBin, removeFromRecycleBin } = useRecycleBin();

  // 统一的同步函数（使用全局回退）
  // src/composables/useNodes.ts
  // 💡 opts.forceProxy：AI 助手可指定某个中转站点执行本次同步（透传给 AgentClient，跳过随机调度）
  const syncNodeBaseInfo = async (id: string, opts?: { forceProxy?: string }) => {
    const nodeExists = nodes.value.some(n => n.id === id);
    if (!nodeExists) throw new Error('Node not found');

    // 💡 点击后第一时间把 UI 切换为 syncing，再去做中转探测，
    // 避免探测耗时导致按钮/状态灯迟迟无反馈的卡顿感
    loading.value = true;
    error.value = null;

    updateNodeRuntime(id, { status: 'syncing' });

    // 🐘 PHP 转发域名节点（域名带 # 隔断，形如 https://front.host/#target.host/k.php）
    //    已完成一次反代、不再接受第二层中转（与 AgentClient.isPhpProxyNode 同判据），
    //    永远不会走中转池 —— 即使全局中转开启也跳过 {中转站}/kisamaproxy/... 探活，
    //    单点刷新此类节点时省掉一次无意义的探测请求
    if (!effectiveNodeDomain(nodes.value.find(n => n.id === id)!).includes('#')) {
      // 💡 刷新前先做一轮中转探测，刷新 healthyDomains 绿灯池，避免抽中离线中转
      // 冷却期/single-flight 保证并发调用只真正探测一轮
      // 🛡️ 独立兜底：池探测自身异常不允许打断置态流水线——它位于 try 块之外，
      //    一旦 reject 节点将永久滞留 syncing（此时刷新按钮禁用，用户无法自救）
      try {
        await probeProxyPoolHealth();
      } catch (e) {
        console.warn('[Sync] 中转池健康探测异常（不影响本次节点同步）:', e);
      }
    }

    try {
      const currentNode = nodes.value.find(n => n.id === id)!;

      // 🔄 shz.al 动态域名节点：每次同步先从发布页解析最新 trycloudflare 隧道地址。
      //    解析成功且值有变化才回写（防 updatedAt 无谓刷新触发云同步比对）；
      //    失败时若已有旧地址则保留退回试连（旧隧道可能还活着），从未解析成功则直接失败——
      //    绝不回落到 shz 域名当 agent 建连（那只会得到误导性的解密/认证错误）
      //    ⚠️ 不要用 isShzHubAlias 跳过解析：节点 domain 的 shz.al/~name 恒为发布页
      //    （带 https:// 前缀同样如此），Hub 别名只出现在 KHUB/中继配置里、面板从不写入
      //    节点 domain；误跳过会让请求直接拼成 https://shz.al/~name/api/baseinfo 而解析失效
      let syncTargetNode = currentNode;
      if (isShzDomain(currentNode.domain)) {
        try {
          const resolvedUrl = await resolveShzTarget(currentNode.domain);
          if (resolvedUrl !== currentNode.resolvedUrl) {
            updateNodeRuntime(id, { resolvedUrl });
            // updateNode 会替换数组元素，currentNode 引用已陈旧，改用最新节点建连
            syncTargetNode = nodes.value.find(n => n.id === id)!;
          }
        } catch (e: any) {
          if (!currentNode.resolvedUrl) throw e;
          console.warn(`[shz Resolver] 节点「${currentNode.name}」解析失败，保留旧隧道地址退回试连:`, e?.message || e);
        }
      }

      const client = createClientForNode(syncTargetNode, globalConfig.value, { forceProxy: opts?.forceProxy });

      const baseinfo = await client.getBaseInfo();
      console.log(`[Debug] 节点 ${currentNode.name} 获取到的 BaseInfo:`, baseinfo);
      
      // 1. 第一道防线：如果返回的是原始字符串，判定为明文或解密未对上
      if (typeof baseinfo === 'string') {
          throw new Error('数据解密或反序列化 JSON 失败，请检查 ECIES/ECDSA 密钥配置');
      }
      
      // 2. 第二道防线：刚性检查结构体合法性
      const isValidBaseInfo = baseinfo && typeof baseinfo === 'object' && ('arch' in baseinfo);
      
      if (!isValidBaseInfo) {
          throw new Error('中转网关异常或隧道断开 (Cloudflare Tunnel Error / Missing arch)');
      }
      
      // 💡 ✨ 3.【核心第三道防线：Session Key 安全门禁】
      // session_key 为空时按 x-encrypted 模式头规范 (docs/API.MD 第十节) 区分处置：
      //   - x-encrypted: false（doFetch 已置位 isPlaintextMode）→ DEBUG 模式，认证形同虚设，
      //     节点判定为在线：session_key 允许缺失（部分实现 DEBUG 下下发 null），放行并告警
      //   - x-encrypted: plain（isPlainAuthMode）→ 生产明文认证模式（PHP 独有）：服务端
      //     恒不下发 session_key（请求/响应均明文、ECDSA 验签照常），缺失属正常，放行并告警
      //   - 头缺失/其他 → 生产模式验签未通过（ECDSA 签名被拒或 ECIES 密钥不匹配）→ 阻断为 error
      if (!baseinfo || !baseinfo.session_key) {
          if (!client.isPlaintextMode && !client.isPlainAuthMode) {
              throw new Error('验签失败：ECDSA 签名未通过或 ECIES 密钥配置不匹配 (密钥配置/Crypto 异常)');
          }
      }

      // 🌟 x-encrypted 模式头规范：DEBUG 模式节点（x-encrypted: false）认证形同虚设，
      // 凭据经 baseinfo 明文下发 —— 连接放行但必须醒目告警，提示尽快关闭 DEBUG
      if (client.isPlaintextMode) {
          console.warn(`[Sync] 节点「${currentNode.name}」处于 DEBUG 模式：认证已关闭，凭据经 baseinfo 明文下发，请尽快关闭 DEBUG`);
      }

      // 🌟 生产明文认证模式（PHP 独有，x-encrypted: plain）：请求/响应 body 均明文（仅 ECDSA 签名认证），
      // 服务端恒不下发 session_key —— 连接放行但提醒确保 HTTPS 链路（机密性由 TLS 承担）
      if (client.isPlainAuthMode) {
          console.warn(`[Sync] 节点「${currentNode.name}」处于生产明文认证模式 (x-encrypted: plain)：请求/响应均明文直发（无 session_key，ECDSA 签名照常），请确保节点走 HTTPS 链路`);
      }
      
      // 🎯 【优化：仅当 IP 首次出现或发生变化时才请求 ISP 情报，减少 API 调用】
      // 💡 初始值不再默认 'isp'：真实类型未知前一律保持 'unknown'，避免凭空乱标
      let fetchedIpType: IpType = (currentNode.ipType as IpType) || 'unknown';
      let fetchedFlag = currentNode.flag || 'UNKNOWN';
      const prevIpv4 = currentNode.baseinfo?.ipv4;
      // 🏠 💡 探测触发规则（满足任一即重新请求）：
      //   1. IP 首次出现或发生变化
      //   2. 未勾选「保留IP信息」
      //   3. flag 或 ipType 任一未持久化
      //   4. 已持久化的 ipType 仍为 'unknown'（刷新/同步时重新尝试获取真实归属）
      const needIpLookup = baseinfo.ipv4 && (
        !prevIpv4 || prevIpv4 !== baseinfo.ipv4 ||
        !keepIpInfo.value || !currentNode.flag ||
        !currentNode.ipType || currentNode.ipType === 'unknown'
      );
      if (needIpLookup) {
        try {
          // 🌐 一体化情报探测（api.iping.cc → 国家不足时 api.country.is 兜底）：国旗 + ipType 同请求获取
          // 全部失败保底 'unknown'，绝不默认为 isp
          // 🏠 未勾选「保留IP信息」时 force 绕过模块级缓存强制重探：单点手动刷新、
          //    批量同步与定时任务（task-daemon）均汇聚于本函数，不 force 的话
          //    探测结果会被首次探测的永久缓存锁死，去掉保留IP信息也拿不到新 IP 类型
          const ipv4 = baseinfo.ipv4 as string;
          const meta = await fetchIpMeta(ipv4, !keepIpInfo.value);
          fetchedIpType = meta?.ipType ?? 'unknown';
          if (meta?.country) fetchedFlag = meta.country.toUpperCase();
        } catch (e) {
          console.warn('[IP Meta Probe] 探针无法透传该节点的公网 IP 情报分类:', e);
        }
      }

      // 4. 唯有通过全部安全防线，才允许标记为 online (ON)
      updateNodeRuntime(id, {
        baseinfo,
        lastConnected: Date.now(),
        status: 'online',
        flag: fetchedFlag,
        ipType: fetchedIpType
      });

      // ✅ 同步成功即清 daemon 退避：单点刷新/全部同步/AI 触发等任一入口成功，
      //    下一轮自动调度都不再跳过该节点（退避只应拦死节点，不拦已恢复的节点）
      clearNodeBackoff(id);

      return baseinfo;
    } catch (err: any) {
      error.value = err.message || 'Sync failed';

      // 智能分流判定
      const isCryptoOrConfigError = 
        err.message?.includes('Decryption') || 
        err.message?.includes('密钥配置') || 
        err.message?.includes('Crypto') ||
        err.statusCode === 500; 

      if (isCryptoOrConfigError) {
        updateNodeRuntime(id, { status: 'error' });
      } else {
        // 🌟 上方抛出的“隧道断开(Missing arch)”由于不带密匙敏感字，会稳稳地掉进这里，
        // 将节点状态完美、准确地回写更新为 'offline'。
        updateNodeRuntime(id, { status: 'offline' });
      }
      throw err;
    } finally {
      loading.value = false;
    }
  };

  const addNode = async (
    name: string,
    domain: string,
    eciesPrivateKey?: string,
    ecdsaPrivateKey?: string,
    incognitoMode?: boolean,
    relayMode?: NodeRelayMode
  ) => {
    const newNode: AgentNode = {
      id: generateUUID(),
      name,
      domain,
      eciesPrivateKey: eciesPrivateKey?.trim() || undefined,
      ecdsaPrivateKey: ecdsaPrivateKey?.trim() || undefined,
      incognitoMode: incognitoMode ?? true, // 无痕模式默认开启
      relayMode: relayMode === 'auto' ? undefined : relayMode, // auto 落库为缺省，与历史节点保持一致
      createdAt: Date.now(),
      status: 'syncing'
    };

    nodes.value.push(newNode);
    saveToStorage();
    scheduleConfigSync('node-added');

    await syncNodeBaseInfo(newNode.id).catch(() => {
      const idx = nodes.value.findIndex(n => n.id === newNode.id);
      if (idx >= 0) nodes.value[idx].status = 'error';
    });

    return newNode.id;
  };

  const updateNode = (id: string, updates: Partial<AgentNode>) => {
    const idx = nodes.value.findIndex(n => n.id === id);
    if (idx === -1) return false;
    nodes.value[idx] = { ...nodes.value[idx], ...updates, updatedAt: Date.now() };
    saveToStorage();
    // ☁️ 配置类变更（编辑/任务等）→ 数秒内上云（调度器防抖；云同步应用期间被抑制）
    scheduleConfigSync('node-updated');
    return true;
  };

  // 运行时态更新：探测心跳/中转解析/IP 情报等只改易变缓存字段（status/baseinfo/
  // lastConnected/flag/ipType/resolvedUrl），刻意不刷新 updatedAt —— 该字段的语义是
  // 「用户配置最后修改时间」，是节点域 LWW 与删除墓碑的裁决依据：心跳若刷新它，
  // 他机的真实配置编辑会被判旧，A 端的删除墓碑会被 B 端心跳刷出来的时间戳反超
  // （节点复活、删除逆转），且同步账本每轮探测后都会误判"本机有改动"。
  // 易变字段本就不参与 nodeStableSignature 比对，不刷新时间戳也不会引发同步风暴
  const updateNodeRuntime = (id: string, updates: Partial<AgentNode>) => {
    const idx = nodes.value.findIndex(n => n.id === id);
    if (idx === -1) return false;
    nodes.value[idx] = { ...nodes.value[idx], ...updates };
    saveToStorage();
    return true;
  };

  // 🗄️ 删除即冻结：移入回收站（软删除），可随时从右侧抽屉恢复；
  // 冻结节点不在 nodes 中，task-daemon 的轮询任务不会对其触发任何事件
  const deleteNode = (id: string) => {
    const node = nodes.value.find(n => n.id === id);
    if (node) moveToRecycleBin(node);
    nodes.value = nodes.value.filter(n => n.id !== id);
    saveToStorage();
    // ☁️ 删除（移入回收站）立即上云：墓碑越早上云，其他机器越早收敛、
    // 复活窗口越小
    scheduleConfigSync('node-deleted');
  };

  // ♻️ 从回收站恢复节点（由 RecycleBin 组件与 takeFromRecycleBin 配对编排）
  const restoreNode = (node: AgentNode): boolean => {
    if (nodes.value.some(n => n.id === node.id)) return false;
    const { deletedAt: _deletedAt, ...rest } = node as AgentNode & { deletedAt?: number };
    // 置为离线，避免携带冻结前的陈旧在线状态造成假绿灯
    nodes.value.push({ ...rest, status: 'offline', updatedAt: Date.now() });
    saveToStorage();
    scheduleConfigSync('node-restored');
    return true;
  };

  // 计算属性 - 实时过滤和排序后的节点列表
  const filteredSortedNodes = computed(() => {
    let result = [...nodes.value]

    // 第一步：根据在线/离线状态进行筛选
    if (filterStatus.value !== 'all') {
      result = result.filter(n => n.status === filterStatus.value)
    }

    // 🔍 第二步：关键词搜索（名称 / 域名 / IPv4 / IPv6）
    const kw = searchQuery.value.trim().toLowerCase()
    if (kw) {
      result = result.filter(n => {
        const name = (n.name || '').toLowerCase()
        const domain = (n.domain || '').toLowerCase()
        const ipv4 = (n.baseinfo?.ipv4 || '').toLowerCase()
        const ipv6 = (n.baseinfo?.ipv6 || '').toLowerCase()
        return name.includes(kw) || domain.includes(kw) || ipv4.includes(kw) || ipv6.includes(kw)
      })
    }

    // 第三步：执行排序逻辑
    result.sort((a, b) => {
      let valA: any = ''
      let valB: any = ''

      if (sortKey.value === 'name') {
        valA = (a.name || '').toLowerCase()
        valB = (b.name || '').toLowerCase()
      } else if (sortKey.value === 'createdAt') {
        valA = a.createdAt || 0
        valB = b.createdAt || 0
      } else if (sortKey.value === 'ip') {
        valA = a.baseinfo?.ipv4 || '0.0.0.0'
        valB = b.baseinfo?.ipv4 || '0.0.0.0'
      }

      if (valA < valB) return sortOrder.value === 'asc' ? -1 : 1
      if (valA > valB) return sortOrder.value === 'asc' ? 1 : -1
      return 0
    })

    return result
  })

  // 💡 ids 可选收窄探测目标：不传默认全量节点；syncOfflineNodes 只把离线主机送进队列
  const syncAllNodes = async (ids?: string[]) => {
    // 批量同步期间抑制 saveToStorage 中的自动推送，统一在最后推送一次
    _suppressStatusPage = true;

    // 💡 各节点在 syncNodeBaseInfo 内部自行置 syncing（逐个反馈 UI），
    //    不再做全量 map 替换——那会生成全新数组引用触发全列表 diff，
    //    且与 syncNodeBaseInfo 内部的置态重复

    // 💡 全部同步前只做一轮中转探测，刷新绿灯池后再批量分发；
    // syncNodeBaseInfo 内部的探测因冷却期/single-flight 复用本轮结果，不会逐节点重复请求
    // 🐘 整表全是 PHP 转发域名节点（带 # 隔断，不走中转）时跳过，一个探活请求都不发
    if (nodes.value.some(n => !effectiveNodeDomain(n).includes('#'))) {
      await probeProxyPoolHealth();
    }

    // 💡 复用 task-daemon 同款并发治理（retry.mapWithConcurrency，限 4）：
    //    无上限并发会打满浏览器连接池，排队反而触发 15s 超时被误判离线
    const targetIds = ids ?? nodes.value.map(n => n.id);
    let success = 0;
    await mapWithConcurrency(
      targetIds,
      4,
      async (id) => {
        const node = nodes.value.find(n => n.id === id);
        try {
          await withRetry(() => syncNodeBaseInfo(id), {
            retries: 1,
            delayMs: 800,
            onRetry: () => console.warn(`[Sync Retry] 节点“${node?.name || id}”首次同步失败，800ms 后重试...`),
          });
          success++;
        } catch {
          console.error(`[Sync Failed] 节点“${node?.name || id}”二次重试依旧失败，已彻底放弃。`);
        }
      }
    );

    // 全部节点同步完成，恢复自动推送并推送一次最终状态
    _suppressStatusPage = false;
    autoPushToStatusPage();

    return { success, total: targetIds.length };
  };

  // 📴 只刷新离线主机：探测目标收窄为当前 status === 'offline' 的节点
  //    （与筛选栏「离线」分段同口径），实现在线主机零打扰的批量重探，
  //    用于「刚恢复网络/服务器已起，只想看离线的那批是否回线」的场景；
  //    无离线节点时直接短路返回 {0,0}，不触发中转探测也不动任何状态
  const syncOfflineNodes = async () => {
    const offlineIds = nodes.value.filter(n => n.status === 'offline').map(n => n.id);
    if (offlineIds.length === 0) return { success: 0, total: 0 };
    return await syncAllNodes(offlineIds);
  };

  const exportConfig = (): string => {
    const payload = {
      version: '1.0',
      exportedAt: Date.now(),
      globalConfig: globalConfig.value,
      nodes: nodes.value
    };
    return JSON.stringify(payload, null, 2);
  };

  /**
   * 应用节点名单到本地（手动导入备份与云同步共用）。
   * @param options.tombstones ☁️ 云同步链路传入的删除墓碑索引（id → 墓碑）：
   *        配置内容与冻结副本一致且时间戳不晚于删除时间的节点维持删除——
   *        活跃列表已有同 id 节点的一并移除（删除传播，保证多机收敛），
   *        仅存在于导入名单的跳过导入（不复活）；内容被真实编辑或时间戳更晚
   *        （手动恢复）的照常存活。手动导入不传此项，显式导入仍按「导入即恢复」。
   * @param options.preserveStamps ☁️ 云同步链路传 true：覆盖路径保留胜者时间戳
   *        而非刷成 Date.now()——这是 LWW 收敛的关键，否则本机时间戳与云端必然
   *        分叉，两台机器每轮互相覆盖、永不收敛。手动导入不传（保持旧的
   *        「导入即最新」语义，灾难恢复时导入内容应获胜）。
   */
  const importConfig = (json: string, options: { tombstones?: Map<string, Tombstone>; preserveStamps?: boolean } = {}): { success: number; skipped: number } => {
    try {
      const parsed = JSON.parse(json);

      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
        throw new Error('无效的配置文件格式：缺少节点列表');
      }

      const importedNodes = parsed.nodes as AgentNode[];
      const importedGlobalConfig = parsed.globalConfig as GlobalConfig;

      if (importedGlobalConfig) {
        saveGlobalConfig(importedGlobalConfig);
      }

      // 🚫 导入归一化：「同步中」是探测进行时的瞬时态，随包漫游会让恢复端
      //    卡在 syncing（旧版推送的历史云端文件可能携带），落库一律按离线
      for (const node of importedNodes) {
        if (node.status === 'syncing') node.status = 'offline';
      }

      // 🪦 墓碑裁决：先于名单合并执行，保证后续「活跃/冻结不共存」过滤
      //    不会把刚移除节点的墓碑误拦
      const { tombstones } = options;
      const deletedByTombstone = new Set<string>();
      if (tombstones && tombstones.size > 0) {
        for (const node of importedNodes) {
          const deletedAt = tombstoneDeletionFor(node, tombstones);
          if (deletedAt === undefined) continue;
          deletedByTombstone.add(node.id!);
          const idx = nodes.value.findIndex(n => n.id === node.id);
          if (idx >= 0) {
            // 冻结副本携带原删除时间戳落回收站（同 id 已有冻结副本则自动跳过）
            moveToRecycleBin(nodes.value[idx], deletedAt);
            nodes.value.splice(idx, 1);
          }
        }
      }

      const existingIds = new Set(nodes.value.map(n => n.id));
      let success = 0, skipped = 0;

      for (const node of importedNodes) {
        if (!node.id || !node.name || !node.domain) continue;
        if (deletedByTombstone.has(node.id)) { skipped++; continue; }

        if (existingIds.has(node.id)) {
          const idx = nodes.value.findIndex(n => n.id === node.id);
          const current = nodes.value[idx];
          // 💡 内容完全一致则原样保留（不动 updatedAt、不丢本地探测缓存），
          //    防止重复导入/定时云同步反复刷新时间戳，造成"永远有变化"的同步死循环
          if (JSON.stringify(nodeStableSignature(current)) === JSON.stringify(nodeStableSignature(node))) {
            skipped++;
            continue;
          }
          nodes.value[idx] = {
            ...current,
            ...node,
            createdAt: node.createdAt ?? current.createdAt,
            // ☁️ 云同步保留胜者时间戳（收敛关键，见 options.preserveStamps 注释）；
            //    手动导入维持「导入即最新」
            updatedAt: options.preserveStamps ? (node.updatedAt ?? current.updatedAt) : Date.now(),
          };
          skipped++;
        } else {
          // 新节点缺 status（新版备份包已剥离该运行时字段）时按离线落库，
          // 与 restoreNode 的「恢复即离线」口径一致，杜绝陈旧假绿灯
          nodes.value.push({ ...node, createdAt: node.createdAt || Date.now(), status: node.status ?? 'offline' });
          success++;
        }
      }

      // 🗄️ 导入即视为恢复：导入成功的节点若此前被冻结在回收站中，
      // 清除其冻结副本，防止同一节点同时存在于活跃列表与回收站。
      // 🪦 被墓碑拦截的节点不在此列——其冻结副本就是删除凭证，必须保留
      removeFromRecycleBin(
        importedNodes
          .filter(n => n.id && n.name && n.domain && !deletedByTombstone.has(n.id))
          .map(n => n.id as string)
      );

      saveToStorage();
      // 批量导入是大变更，绕过防抖立即落盘
      flushPersist();
      // ☁️ 导入即变更 → 数秒内上云（云同步链路调用时处于抑制窗口内，不会自触发）
      scheduleConfigSync('config-imported');
      return { success, skipped };
    } catch (e: any) {
      throw new Error(e.message || '导入失败，文件内容格式错误');
    }
  };

  const onlineCount = computed(() =>
    nodes.value.filter(n => n.status === 'online').length
  );

  /**
   * 🚩 手动强制 IP 情报探测（国旗 + ISP 定性）——AI 助手 probeIpInfo 白名单动作的底座：
   * 不走节点同步，直接对节点已知的公网 IPv4 跑完整探测链（gbjs.sld.tw → 备份组 → country.is，
   * force 绕过缓存），更新 flag/ipType 并持久化。
   * 探测无结果时保留原值不覆盖（与同步路径的"保底 unknown"区分开，手动指令不毁旧情报）。
   */
  const probeNodeIpInfo = async (nodeIdOrName: string): Promise<string> => {
    const node = nodes.value.find(n => n.name === nodeIdOrName || n.id === nodeIdOrName);
    if (!node) throw new Error(`找不到节点: ${nodeIdOrName}（可先调用 getNodeList 获取准确名称）`);
    const ipv4 = node.baseinfo?.ipv4;
    if (!ipv4) {
      throw new Error(`节点「${node.name}」没有已知公网 IPv4（baseinfo.ipv4 为空，从未同步成功或已离线丢失情报），无法探测 IP 情报`);
    }
    const beforeFlag = node.flag || 'UNKNOWN';
    const beforeType: IpType = (node.ipType as IpType) || 'unknown';
    const meta = await fetchIpMeta(ipv4, true);
    if (!meta) {
      return `节点「${node.name}」(${ipv4}) 探测链路未返回情报，保留原值（flag=${beforeFlag}, ipType=${beforeType}）`;
    }
    const afterFlag = meta.country ? meta.country.toUpperCase() : beforeFlag;
    const afterType = meta.ipType ?? beforeType;
    updateNodeRuntime(node.id, { flag: afterFlag, ipType: afterType });
    saveToStorage();
    return `节点「${node.name}」(${ipv4})：${beforeFlag}/${beforeType} → ${afterFlag}/${afterType}`;
  };

  return {
    nodes,

    filterStatus,
    sortKey,
    sortOrder,
    searchQuery,
    filteredSortedNodes,
    viewMode,
    keepIpInfo,

    loading,
    error,
    onlineCount,
    addNode,
    updateNode,
    updateNodeRuntime,
    deleteNode,
    restoreNode,
    syncNodeBaseInfo,
    probeNodeIpInfo,
    syncAllNodes,
    syncOfflineNodes,
    exportConfig,
    importConfig,
    globalConfig,
    saveGlobalConfig,
    statusBoardUrl,
    statusBoardFallbackUrl,
    statusBoardEffectiveUrl,
    saveStatusBoardUrl,
    reloadStatusBoardUrl,
    refresh: loadFromStorage
  };
}