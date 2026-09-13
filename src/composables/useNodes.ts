// src/composables/useNodes.ts
import { ref, computed, watch, type Ref } from 'vue'; // ✨ 引入 watch 监听器
import { AgentClient, createClientForNode, effectiveNodeDomain, type BaseInfo } from '../lib/agent-client';
import { isShzDomain, resolveShzTarget } from '../lib/shz-resolver';
import { withRetry } from '../lib/retry';
import { probeProxyPoolHealth } from '../lib/proxy-health';
import { fetchIpMeta, fetchFlag, type IpType } from '../lib/check_iptype';
import type { AgentNode, NodeRelayMode } from '../types';
import { nodeStableSignature } from '../lib/node-stable';
import { useRecycleBin } from './useRecycleBin';

/**
 * 🚩 国旗状态统一入口：传入节点列表 ref，返回 Record<nodeId, flag> 响应式映射。
 * 💡 勾选「保留IP信息」且 flag 与 ipType 均已持久化时直接复用，刷新后不再重复请求；
 *    探测结果经由模块级缓存（check_iptype）在 Card/Table 两种视图间共享，
 *    由 NodeList 层调用一次后以 prop 下发，组件自身不再各自探测
 */
export function useFlagStatuses(nodes: Ref<AgentNode[]>) {
  const flagStatuses = ref<Record<string, string>>({});

  const updateAll = () => {
    nodes.value.forEach(async (node) => {
      if (keepIpInfo.value && node.flag && node.ipType) {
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
watch(viewMode, (newVal) => localStorage.setItem(VIEW_MODE_KEY, newVal));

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
watch(keepIpInfo, (newVal) =>
  localStorage.setItem(KEEP_IP_INFO_KEY, newVal ? 'true' : 'false')
);
const sortOrder = ref<'asc' | 'desc'>(
  (localStorage.getItem(SORT_ORDER_KEY) as any) || 'desc'     // 默认倒序
);

// 🔍 新增：节点快捷搜索关键词（名称 / 域名 / IP）
const SEARCH_KEY = 'agent_search_query';
const searchQuery = ref(localStorage.getItem(SEARCH_KEY) || '');
watch(searchQuery, (newVal) => localStorage.setItem(SEARCH_KEY, newVal));

// ========================================================
// 2. ✨ 新增：使用全局 watch 自动将状态同步到 localStorage
// ========================================================
watch(filterStatus, (newVal) => localStorage.setItem(FILTER_STATUS_KEY, newVal));
watch(sortKey, (newVal) => localStorage.setItem(SORT_KEY_KEY, newVal));
watch(sortOrder, (newVal) => localStorage.setItem(SORT_ORDER_KEY, newVal));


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

// 上次推送到状态页的节点快照（序列化后的 id+name+domain，用于判断是否真正有变更）
let _lastPushedSnapshot: string | null = null;

const autoPushToStatusPage = async () => {
  try {
    // 1. 检查状态页面配置是否开启
    const statusRaw = localStorage.getItem('kisama_status_page_config');
    if (!statusRaw) return;

    const parsed = JSON.parse(statusRaw);
    if (!parsed.enabled || !parsed.url) return;

    // 2. 提取当前资产快照（仅非敏感字段），与上次推送的快照比对
    // 🔄 domain 发布实际连接地址：shz 节点发解析出的隧道地址（未解析成功兜底发 shz.al 源域名）
    const currentClean = nodes.value.map(n => ({
      id: n.id,
      name: n.name,
      domain: effectiveNodeDomain(n)
    }));
    const currentSnapshot = JSON.stringify(currentClean);
    // 名称/域名/ID 均无变化 → 无需重新发布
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

    updateNode(id, { status: 'syncing' });

    // 💡 刷新前先做一轮中转探测，刷新 healthyDomains 绿灯池，避免抽中离线中转
    // 冷却期/single-flight 保证并发调用只真正探测一轮
    await probeProxyPoolHealth();

    try {
      const currentNode = nodes.value.find(n => n.id === id)!;

      // 🔄 shz.al 动态域名节点：每次同步先从发布页解析最新 trycloudflare 隧道地址。
      //    解析成功且值有变化才回写（防 updatedAt 无谓刷新触发云同步比对）；
      //    失败时若已有旧地址则保留退回试连（旧隧道可能还活着），从未解析成功则直接失败——
      //    绝不回落到 shz 域名当 agent 建连（那只会得到误导性的解密/认证错误）
      let syncTargetNode = currentNode;
      if (isShzDomain(currentNode.domain)) {
        try {
          const resolvedUrl = await resolveShzTarget(currentNode.domain);
          if (resolvedUrl !== currentNode.resolvedUrl) {
            updateNode(id, { resolvedUrl });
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
      // 即使返回了合法 JSON，只要 session_key 为空、不存在或为 null，
      // 立刻阻断连接放行，按 x-encrypted 模式头规范 (docs/API.MD 第十节) 区分失败原因：
      //   - x-encrypted: false → 旧版违规实现（规范下 DEBUG 节点必带 session_key）
      //   - 头缺失/其他 → 生产模式验签未通过（ECDSA 签名被拒或 ECIES 密钥不匹配）
      // 两者均自动分流进入 error (ERR) 状态
      if (!baseinfo || !baseinfo.session_key) {
          if (client.isPlaintextMode) {
              throw new Error('节点响应携带 x-encrypted: false 却缺失 session_key：旧版违规实现，请升级代理端 (密钥配置/Crypto 异常)');
          }
          throw new Error('验签失败：ECDSA 签名未通过或 ECIES 密钥配置不匹配 (密钥配置/Crypto 异常)');
      }

      // 🌟 x-encrypted 模式头规范：DEBUG 模式节点（x-encrypted: false）认证形同虚设，
      // 凭据经 baseinfo 明文下发 —— 连接放行但必须醒目告警，提示尽快关闭 DEBUG
      if (client.isPlaintextMode) {
          console.warn(`[Sync] 节点「${currentNode.name}」处于 DEBUG 模式：认证已关闭，凭据经 baseinfo 明文下发，请尽快关闭 DEBUG`);
      }

      // 🌟 生产明文认证模式（PHP 独有，x-encrypted: plain）：响应 body 明文（请求仍 AES 加密），
      // 连接放行但提醒确保 HTTPS 链路（机密性由 TLS 承担）
      if (client.isPlainAuthMode) {
          console.warn(`[Sync] 节点「${currentNode.name}」处于生产明文认证模式 (x-encrypted: plain)：响应 body 未加密，请确保节点走 HTTPS 链路`);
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
          const ipv4 = baseinfo.ipv4 as string;
          const meta = await fetchIpMeta(ipv4);
          fetchedIpType = meta?.ipType ?? 'unknown';
          if (meta?.country) fetchedFlag = meta.country.toUpperCase();
        } catch (e) {
          console.warn('[IP Meta Probe] 探针无法透传该节点的公网 IP 情报分类:', e);
        }
      }

      // 4. 唯有通过全部安全防线，才允许标记为 online (ON)
      updateNode(id, {
        baseinfo,
        lastConnected: Date.now(),
        status: 'online',
        flag: fetchedFlag,
        ipType: fetchedIpType
      });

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
        updateNode(id, { status: 'error' }); 
      } else {
        // 🌟 上方抛出的“隧道断开(Missing arch)”由于不带密匙敏感字，会稳稳地掉进这里，
        // 将节点状态完美、准确地回写更新为 'offline'。
        updateNode(id, { status: 'offline' }); 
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
    return true;
  };

  // 🗄️ 删除即冻结：移入回收站（软删除），可随时从右侧抽屉恢复；
  // 冻结节点不在 nodes 中，task-daemon 的轮询任务不会对其触发任何事件
  const deleteNode = (id: string) => {
    const node = nodes.value.find(n => n.id === id);
    if (node) moveToRecycleBin(node);
    nodes.value = nodes.value.filter(n => n.id !== id);
    saveToStorage();
  };

  // ♻️ 从回收站恢复节点（由 RecycleBin 组件与 takeFromRecycleBin 配对编排）
  const restoreNode = (node: AgentNode): boolean => {
    if (nodes.value.some(n => n.id === node.id)) return false;
    const { deletedAt: _deletedAt, ...rest } = node as AgentNode & { deletedAt?: number };
    // 置为离线，避免携带冻结前的陈旧在线状态造成假绿灯
    nodes.value.push({ ...rest, status: 'offline', updatedAt: Date.now() });
    saveToStorage();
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

  const syncAllNodes = async () => {
    // 批量同步期间抑制 saveToStorage 中的自动推送，统一在最后推送一次
    _suppressStatusPage = true;

    // 💡 各节点在 syncNodeBaseInfo 内部自行置 syncing（逐个反馈 UI），
    //    不再做全量 map 替换——那会生成全新数组引用触发全列表 diff，
    //    且与 syncNodeBaseInfo 内部的置态重复

    // 💡 全部同步前只做一轮中转探测，刷新绿灯池后再批量分发；
    // syncNodeBaseInfo 内部的探测因冷却期/single-flight 复用本轮结果，不会逐节点重复请求
    await probeProxyPoolHealth();

    const syncWithRetry = (id: string) => {
      const node = nodes.value.find(n => n.id === id);
      return withRetry(() => syncNodeBaseInfo(id), {
        retries: 1,
        onRetry: () => console.warn(`[Sync Retry] 节点“${node?.name || id}”首次同步失败，正在尝试立刻重试...`),
      }).catch((secondErr) => {
        console.error(`[Sync Failed] 节点“${node?.name || id}”二次重试依旧失败，已彻底放弃。`);
        throw secondErr;
      });
    };

    const results = await Promise.allSettled(
      nodes.value.map(n => syncWithRetry(n.id))
    );

    // 全部节点同步完成，恢复自动推送并推送一次最终状态
    _suppressStatusPage = false;
    autoPushToStatusPage();

    const success = results.filter(r => r.status === 'fulfilled').length;
    return { success, total: nodes.value.length };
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

  const importConfig = (json: string): { success: number; skipped: number } => {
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

      const existingIds = new Set(nodes.value.map(n => n.id));
      let success = 0, skipped = 0;

      for (const node of importedNodes) {
        if (!node.id || !node.name || !node.domain) continue;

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
            updatedAt: Date.now(),
          };
          skipped++;
        } else {
          nodes.value.push({ ...node, createdAt: node.createdAt || Date.now() });
          success++;
        }
      }

      // 🗄️ 导入即视为恢复：导入成功的节点若此前被冻结在回收站中，
      // 清除其冻结副本，防止同一节点同时存在于活跃列表与回收站
      removeFromRecycleBin(importedNodes.filter(n => n.id && n.name && n.domain).map(n => n.id));

      saveToStorage();
      // 批量导入是大变更，绕过防抖立即落盘
      flushPersist();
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
    updateNode(node.id, { flag: afterFlag, ipType: afterType });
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
    deleteNode,
    restoreNode,
    syncNodeBaseInfo,
    probeNodeIpInfo,
    syncAllNodes,
    exportConfig,
    importConfig,
    globalConfig,
    saveGlobalConfig,
    refresh: loadFromStorage
  };
}