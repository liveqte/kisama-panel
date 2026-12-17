// src/lib/configsync.ts
/**
 * ============================================================
 *  Kisama 配置云同步引擎（WebDAV · 分域合并策略）
 * ============================================================
 *
 * 【同步对象】
 *  远端文件 kisama.json —— 与「📤 导出」完全同构的全量备份包：
 *  {
 *    dataType: 'kisama_full_backup',
 *    version,
 *    nodes: { version, exportedAt, globalConfig, nodes: AgentNode[] },
 *    globalSettings: { proxy, statusPage, customStyle, customScript, extraStorage }
 *  }
 *
 * 【分域合并策略（借鉴 RFC 7386 JSON Merge Patch 设计理念）】
 *  RFC 7386 的核心原则：对象按键递归合并、标量域只整体替换、绝不拼接半新半旧状态。
 *  本引擎把备份包拆成两类域，分别套用不同规则：
 *
 *  ▌域 1：节点名单（有主键集合）
 *    - 按 node.id 取两侧并集；
 *    - 同 id 节点比较 updatedAt（缺省回退 createdAt），时间新者胜；
 *    - 等价于把数组建模为"以 id 为键的对象"后逐键 Last-Writer-Wins。
 *
 *  ▌域 2：其余全部设置（无主键标量域，含 proxy / statusPage / 样式 /
 *    脚本 / extraStorage / 全局密钥 globalConfig）
 *    - 作为一个整体，跟随「较新的一方」整域替换；
 *    - 「谁较新」不依赖系统时钟（跨设备时钟不可信），而是靠本地同步账本
 *      localStorage['kisama_sync_state'] 里记录的"上次成功同步时的内容快照"：
 *        · 本机内容 ≠ 账本快照 → 上次同步后本机改过 → 设置域听本机的；
 *        · 本机内容 =  账本快照 → 本机没动过 → 设置域听远端的；
 *        · 无账本（首次同步）   → 默认本机优先（操作者正坐在这台机器前）。
 *
 * 【三种局面自动路由】runConfigSync() 的触发点（幂等，重复调用无副作用）：
 *  登录后首同步 / daemon 每 10 分钟轮询（启动 +5s 首跑、切回标签页欠账补拉）/
 *  变更即触发（config-sync-scheduler 防抖 4s，配置写入点调用 scheduleConfigSync）。
 *  路由规则：
 *  1. 远端无文件 + 本地有节点   → 直接推送本地全量上去（pushed）
 *  2. 远端有文件 + 本地无节点   → 拉取远端并应用到本机（pulled）
 *  3. 双方都有                 → 快速通道：内容一致直接结束（in-sync）；
 *                                否则分域合并 → 先推远端 → 再应用本地（merged）
 *
 * 【安全带】
 *  - 覆盖远端前，旧 kisama.json 先另存 kisama.backup.json（仅保留最近一代）；
 *  - 远端 JSON 损坏 → 坏文件先挪进 backup 再按"远端无"自愈，绝不拿坏数据碰本地；
 *  - dataType 不识别的远端包拒绝应用并报错；
 *  - 模块级 single-flight 锁：登录触发与定时触发撞车时自动跳过后到者。
 *
 * 【收敛不变式（防循环推送的关键）】
 *  任何一次成功同步结束时，必然满足：本地 == 远端 == 账本快照。
 *  合并流程刻意采用「先应用本地 → 从落盘结果重建最终包 → 推送该最终包」的顺序，
 *  保证推上云端的字节与账本记录完全一致，因此定时任务每 10 分钟重复调用是幂等的。
 *
 * 【删除传播（墓碑裁决）】
 *  回收站冻结条目（deletedAt）在云同步链路充当删除墓碑（node-tombstone.ts）：
 *    · 配置内容与冻结副本一致 且 节点时间戳不晚于删除时间 → 维持删除：
 *      不复活；他机活跃副本一并移除并落冻结副本（保证多机收敛）；
 *    · 内容被真实编辑 / 时间戳晚于删除（手动恢复）→ 节点存活，墓碑随之清理；
 *    · 探测心跳不参与裁决（易变字段经 updateNodeRuntime 更新、不刷新 updatedAt，
 *      内容指纹亦剔除之）——A 端的删除不会被 B 端的心跳时间戳反超逆转；
 *    · 手动导入备份不走墓碑（显式导入即恢复）。
 *  已知限制：彻底删除/清空回收站不传播——远端墓碑并集会回填为"已删除"态
 *  而非复活，但真删仍需删除远端文件或走导出/导入覆盖。
 *  迁移提示：旧版本探测心跳曾刷新 updatedAt，升级前已产生的"删除被复活"
 *  状态，在两端都升级后重新删除一次即可正常传播。
 *
 * 【运行时状态不漫游】
 *  - 打包时剥离节点 status：备份包是纯配置语义，探测中/在线等瞬时态漫游
 *    会在恢复端造成卡「同步中」/假绿灯；
 *  - 节点探测缓存字段（baseinfo/lastConnected/ipType/flag）不参与
 *    合并与比对，见 node-stable.ts。
 * ============================================================
 */

import { createWebDavClient, loadWebDavConfig, WebDavError, type WebDavClient } from './webdav';
import { useNodes } from '../composables/useNodes';
import { useRecycleBin } from '../composables/useRecycleBin';
import { injectCustomStyle, injectCustomScript } from './runtime-inject';
import { nodeStableSignature } from './node-stable';
import { buildTombstoneIndex } from './node-tombstone';
import { registerConfigSyncExecutor, runSuppressed } from './config-sync-scheduler';
import { reportWebDavLink } from './webdav-status';
import { resolveThemeDark, isThemeMode } from './theme'; // 🌓 主题档位换算（浅/深/自动）

// ==================== 常量 ====================

/** 远端配置文件名（相对 basePath） */
export const REMOTE_CONFIG_FILE = 'kisama.json';
/** 覆盖远端前的最近一代留档 */
export const REMOTE_BACKUP_FILE = 'kisama.backup.json';

// ==================== 打包 / 应用（导出、导入、云同步三方共用） ====================

/**
 * 打包进 extraStorage 时需要排除的键：
 *  - agent_nodes_config：节点名单单独走顶层 nodes 字段
 *  - 四个旧版具名键：继续以 proxy/statusPage/customStyle/customScript 字段存在，
 *    保证「新版本导出的包」被「旧版本面板」导入时不丢这四项配置
 */
const BUNDLE_EXCLUDED_KEYS = [
  'agent_nodes_config',
  // 🗄️ 回收站单独走顶层 recycleBin 字段（按 id 并集合并，而非整包覆盖）
  'agent_recycle_bin',
  'kisama_proxy_config',
  'kisama_status_page_config',
  'kisama_custom_style',
  'kisama_custom_script',
  // ☁️ 同步账本是「设备本地」的记忆，绝不随备份包漫游：
  // 若被同步到他机，会使对方误判"本机自上次同步后没有改动"，进而错误让渡设置域归属权
  'kisama_sync_state_hash',
  'kisama_sync_state_at',
  'kisama_sync_state', // 旧版嵌套转义格式，仅作清理残留
  // 🔍 搜索词是会话态（每次键入都变化）：不漫游到其他设备，
  // 也不该因键入而翻转同步账本、触发无谓的云同步
  'agent_search_query',
  // 🎛️ 「后台轮询暂停」是设备本地运行态（全局任务中心页脚开关）：
  // 暂停的是"这台浏览器的周期轮询"，随备份漫游会让它机在导入后静默停摆（被当成 bug）；
  // 换设备恢复后回落到默认「轮询进行中」才是安全默认值
  'kisama_task_daemon_paused',
  // ⚙️ 「后台轮询参数」（三循环开关+周期，设置-通用设置 / 任务中心页脚）同为设备本地运行态：
  // 周期/开关描述"这台浏览器的后台自动行为"，随包漫游会让它机导入后无声改变轮询节奏
  'kisama_task_poll_prefs',
];

/**
 * 构建全量备份包。
 * @param options.forCloudSync 云同步专用：额外排除 kisama_webdav_config。
 *        WebDAV 连接参数是"连上远端的前提"，被远端数据反向覆盖属于本末倒置
 *        （换设备时若包里带着旧地址，还会悄悄把本机刚填好的连接信息冲掉）；
 *        本地 📤 导出不传此参，维持原行为（含 WebDAV 配置）。
 */
export const buildFullBackupBundle = (options: { forCloudSync?: boolean } = {}) => {
  const { exportConfig } = useNodes();
  const { recycledNodes } = useRecycleBin();
  const excludedKeys = options.forCloudSync
    ? [...BUNDLE_EXCLUDED_KEYS, 'kisama_webdav_config']
    : BUNDLE_EXCLUDED_KEYS;

  // 除排除清单外，把 localStorage 其余全部键值以「原始字符串」形式无损收录，
  // 不做任何 parse/stringify 往返，确保恢复时逐字节还原、绝不变形
  const extraStorage: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || excludedKeys.includes(key)) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    extraStorage[key] = raw;
  }

  // 🚫 剥离节点运行时状态 status：备份包是"纯配置"语义，探测中/在线等瞬时态
  //    一旦随包漫游，会在恢复端造成卡「同步中」（syncing 期间刷新按钮禁用，
  //    用户无法自救）或陈旧假绿灯。导入侧的同步归一化见 useNodes.importConfig；
  //    探测缓存 baseinfo/ipType/flag 属用户看重的 IP 情报，保留
  // 🚫 tasksPendingSync 一并剥离：它是本设备「本地改动尚未同步到主机」的
  //    队列状态，漫游到其他设备只会诱发一次无意义的重复推送
  const nodePayload = JSON.parse(exportConfig());
  nodePayload.nodes = (Array.isArray(nodePayload.nodes) ? nodePayload.nodes : []).map(
    ({ status: _runtimeStatus, tasksPendingSync: _pendingTasks, ...rest }: any) => rest
  );

  return {
    dataType: 'kisama_full_backup' as const,
    version: '1.2.0',
    nodes: nodePayload,
    // 🗄️ 回收站（冻结节点）：旧版本面板导入时会忽略此未知字段，天然向后兼容
    recycleBin: JSON.parse(JSON.stringify(recycledNodes.value)),
    globalSettings: {
      proxy: JSON.parse(localStorage.getItem('kisama_proxy_config') || 'null'),
      statusPage: JSON.parse(localStorage.getItem('kisama_status_page_config') || 'null'),
      customStyle: localStorage.getItem('kisama_custom_style') || '',
      customScript: localStorage.getItem('kisama_custom_script') || '',
      extraStorage,
    },
  };
};

/**
 * 应用全量备份包到本机。
 * @param options.fromCloudSync 云同步链路专用：
 *        1. 即使包里带了 kisama_webdav_config（如旧版本推送的历史文件）
 *           也拒绝覆盖本机连接配置，防止自断连接；
 *        2. 以「本机回收站 ∪ 包内回收站」构建删除墓碑索引传入 importConfig，
 *           配置内容与冻结副本一致且时间戳不晚于删除时间的节点维持删除
 *           （不复活/从活跃列表移除），并保留胜者时间戳保证收敛。
 *           手动 📥 导入不传此参，显式导入仍按「导入即恢复」处理。
 */
export const applyFullBackupBundle = (json: any, options: { fromCloudSync?: boolean } = {}) => {
  const { importConfig, reloadStatusBoardUrl } = useNodes();
  const { mergeRecycleBin, recycledNodes } = useRecycleBin();

  // ☁️ 墓碑索引先于名单合并构建：本机冻结条目与包内冻结条目按 id 收拢，
  //    同 id 取较大 deletedAt（与 mergeRecycleBin 的并集口径一致）
  const tombstones = options.fromCloudSync
    ? buildTombstoneIndex([...recycledNodes.value, ...(Array.isArray(json.recycleBin) ? json.recycleBin : [])])
    : undefined;

  // 1. 还原节点资产（☁️ 云同步保留胜者时间戳保证 LWW 收敛；手动导入保持「导入即最新」）
  importConfig(JSON.stringify(json.nodes), {
    tombstones,
    preserveStamps: options.fromCloudSync,
  });

  // 1.5 🗄️ 合并回收站（冻结节点）：按 id 并集、deletedAt 新者胜，
  //     不整包覆盖本机；旧版备份包无 recycleBin 字段则完全不动本地回收站。
  //     已存在于活跃列表的 id 不并入，保证「活跃/冻结不共存」不变量
  if (Array.isArray(json.recycleBin)) {
    const { nodes } = useNodes();
    const activeIds = new Set(nodes.value.map(n => n.id));
    mergeRecycleBin(json.recycleBin.filter((n: any) => n?.id && !activeIds.has(n.id)));
  }

  const gs = json.globalSettings || {};

  // 2. 还原旧版四个具名键（同时兼容旧版备份包：老包只有这四个字段）
  if (gs.proxy) {
    localStorage.setItem('kisama_proxy_config', JSON.stringify(gs.proxy));
  }
  if (gs.statusPage) {
    localStorage.setItem('kisama_status_page_config', JSON.stringify(gs.statusPage));
  }
  if (gs.customStyle !== undefined) {
    localStorage.setItem('kisama_custom_style', gs.customStyle);
    injectCustomStyle(gs.customStyle);
  }
  if (gs.customScript !== undefined) {
    localStorage.setItem('kisama_custom_script', gs.customScript);
    injectCustomScript(gs.customScript);
  }

  // 3. 还原 v1.1 全量键值（原始字符串逐字节写回，保证与导出前完全一致）
  if (gs.extraStorage && typeof gs.extraStorage === 'object') {
    Object.entries(gs.extraStorage).forEach(([key, raw]) => {
      // ☁️ 云同步链路：WebDAV 连接参数只属于本机，绝不接受远端反向覆盖
      if (options.fromCloudSync && key === 'kisama_webdav_config') return;
      // 🎛️ 后台轮询暂停态不接受任何备份包还原（防旧包/他机备份混入）：
      // 导入备份后应回到默认轮询态，静默停摆比"N 秒后自动跑一轮"危险得多
      if (key === 'kisama_task_daemon_paused') return;
      // ⚙️ 后台轮询参数（三循环开关+周期）同理不接受任何备份包还原，
      // 防御旧版面板云同步的包把该键漂移进来覆盖本机设置
      if (key === 'kisama_task_poll_prefs') return;
      localStorage.setItem(key, String(raw));
    });
    // 主题是少数有运行时热态的键，还原后立即生效（auto 档按当前时段判定）
    const theme = (gs.extraStorage as Record<string, string>)['kisama_theme'];
    if (isThemeMode(theme)) {
      document.documentElement.setAttribute('data-theme', resolveThemeDark(theme) ? 'dark' : 'light');
    }
  }

  // 📊 监测面板关联地址与接收端 URL（留空时的默认回退来源）同为有运行时热态的键
  //    （顶栏「📊 监测面板」入口随生效地址显隐）：以落盘结果为准重读，入口无需刷新页面即跟随备份包 / 云端配置
  reloadStatusBoardUrl();
};

// ==================== 内容比对基建 ====================

/** 递归稳定化序列化：键排序，消除键序差异造成的假性变化 */
const stableStringify = (v: any): any => {
  if (Array.isArray(v)) return v.map(stableStringify);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((o: Record<string, any>, k) => {
      o[k] = stableStringify(v[k]);
      return o;
    }, {});
  }
  return v;
};

const nodesListOf = (bundle: any): any[] =>
  Array.isArray(bundle?.nodes?.nodes) ? bundle.nodes.nodes : [];

/** 内容指纹：节点稳定特征（按 id 排序）+ 设置域整体。与 exportedAt 等易变字段无关 */
const canonicalize = (bundle: any): string =>
  JSON.stringify(stableStringify({
    n: nodesListOf(bundle)
      .map(nodeStableSignature)
      .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id))),
    g: { gc: bundle?.nodes?.globalConfig ?? null, gs: fingerprintOfGlobalSettings(bundle?.globalSettings) },
  }));

/**
 * 设置域指纹投影：剔除 proxy.healthyDomains。绿灯池是探活后台反复回写的
 * 运行时缓存，若纳入指纹，每轮探活都会让同步账本误判「本机有改动」，
 * 造成设置域归属抖动与无谓推送。包内照带（恢复端健康池照常工作），仅比对时剔除。
 */
const fingerprintOfGlobalSettings = (gs: any): any => {
  if (!gs || typeof gs !== 'object') return gs ?? null;
  const proxy = gs.proxy && typeof gs.proxy === 'object'
    ? { ...gs.proxy, healthyDomains: undefined }
    : gs.proxy;
  return { ...gs, proxy };
};

/** 域 1 合并：按 id 并集，同 id 取 updatedAt 新者（平局偏向 local） */
export function mergeNodesById(localNodes: any[], remoteNodes: any[]): any[] {
  const stampOf = (n: any) => n?.updatedAt ?? n?.createdAt ?? 0;
  const map = new Map<string, { node: any; ts: number; local: boolean }>();
  for (const n of localNodes) {
    if (!n?.id) continue;
    map.set(n.id, { node: n, ts: stampOf(n), local: true });
  }
  for (const n of remoteNodes) {
    if (!n?.id) continue;
    const cur = map.get(n.id);
    if (!cur) map.set(n.id, { node: n, ts: stampOf(n), local: false });
    else if (stampOf(n) > cur.ts) map.set(n.id, { node: n, ts: stampOf(n), local: false });
    // 平局或远端更旧 → 保留现有
  }
  return Array.from(map.values()).map(e => e.node);
}

// ==================== 本地同步账本 ====================
// 平铺双键存储：hash 原文直存，无 JSON 嵌套转义，肉眼可查、体积零浪费

interface SyncState { hash: string; at: number }

const SYNC_STATE_HASH_KEY = 'kisama_sync_state_hash';
const SYNC_STATE_AT_KEY = 'kisama_sync_state_at';

const loadSyncState = (): SyncState | null => {
  try {
    // 迁移清理：移除旧版嵌套转义格式的账本（其内容已不可信，清空后按"首次同步"重新建立）
    if (localStorage.getItem('kisama_sync_state') !== null) {
      localStorage.removeItem('kisama_sync_state');
    }
    const hash = localStorage.getItem(SYNC_STATE_HASH_KEY);
    if (!hash) return null;
    return { hash, at: Number(localStorage.getItem(SYNC_STATE_AT_KEY) || 0) };
  } catch {
    return null;
  }
};

const saveSyncState = (hash: string) => {
  try {
    localStorage.setItem(SYNC_STATE_HASH_KEY, hash);
    localStorage.setItem(SYNC_STATE_AT_KEY, String(Date.now()));
  } catch { /* 存储满等异常不阻塞同步主流程 */ }
};

// ==================== 同步主入口 ====================

export type ConfigSyncOutcome =
  | 'no-login'  // 未登录 WebDAV，静默跳过
  | 'busy'      // 上一轮尚未结束（single-flight）
  | 'in-sync'   // 双方内容一致，无事发生
  | 'pushed'    // 远端缺失/损坏，已用本地覆盖修复
  | 'pulled'    // 本地无节点，已拉取云端应用
  | 'merged'    // 双方都有，已分域合并
  | 'error';    // 失败（网络/格式等），数据未动

export interface ConfigSyncOptions {
  /** UI 通知回调（定时任务可不传，库内仅 console 记录） */
  notify?: (message: string, type?: 'success' | 'error' | 'info') => void;
}

let _running = false;

/** 会话级缓存：本页面生命周期内已确认存在的远端根目录，避免每轮定时同步重复探测 */
const ensuredBaseDirs = new Set<string>();

const ensureRemoteBaseDir = async (client: WebDavClient): Promise<void> => {
  const cfg = loadWebDavConfig();
  const key = `${cfg?.serverUrl ?? ''}|${cfg?.basePath ?? ''}`;
  if (ensuredBaseDirs.has(key)) return;
  await client.ensureBaseDir();
  ensuredBaseDirs.add(key);
};

/** 推送条件冲突：远端已被他机更新（If-Match/If-None-Match 校验未通过，HTTP 412） */
const isPushConflict = (e: unknown): boolean =>
  e instanceof WebDavError && e.statusCode === 412;

/**
 * 配置云同步主入口 —— 自动识别三种局面并路由到对应策略。
 * 幂等：可被登录流程与定时任务随意重复调用，收敛后重复调用不再产生任何写入。
 * 每轮结束时向全局 webdav-status 上报链路健康，供首页「已登录」按钮展示现状。
 */
export async function runConfigSync(options: ConfigSyncOptions = {}): Promise<ConfigSyncOutcome> {
  const outcome = await runConfigSyncCore(options);

  if (outcome === 'pushed' || outcome === 'pulled' || outcome === 'merged' || outcome === 'in-sync') {
    reportWebDavLink('ok');
  } else if (outcome === 'no-login') {
    reportWebDavLink('unknown');
  }
  // 'busy' 不改变现有状态；'error' 已在 core 内部携带错误信息上报

  return outcome;
}

async function runConfigSyncCore(options: ConfigSyncOptions = {}): Promise<ConfigSyncOutcome> {
  const notify = options.notify;

  if (_running) {
    console.info('[ConfigSync] 上一轮同步尚未结束，本次触发跳过');
    return 'busy';
  }
  _running = true;

  try {
    const client = createWebDavClient();
    if (!client) {
      console.info('[ConfigSync] 未登录 WebDAV，跳过');
      return 'no-login';
    }

    // 推送前懒确保远端根目录存在：首轮探测/建目录，之后命中会话缓存零额外请求
    let baseDirReady = false;
    const ensureBaseDirForPush = async () => {
      if (baseDirReady) return;
      await ensureRemoteBaseDir(client);
      baseDirReady = true;
    };

    // 【并发安全主循环】每次尝试都重建本地快照并重新下载远端：推送撞上他机
    // 并发写入（412，需服务器/中转支持 ETag）时，基于双方最新状态重新合并再推，
    // 任何一方的变更都不会被静默覆盖。远端无 ETag → 条件头不携带 → 降级为
    // 无条件推送，行为与历史版本完全一致。
    for (let attempt = 0; attempt < 2; attempt++) {
      const localBundle = buildFullBackupBundle({ forCloudSync: true });
      const localHasNodes = nodesListOf(localBundle).length > 0;
      const localCanonical = canonicalize(localBundle);

      const { text: remoteRaw, etag: remoteEtag } = await client.downloadTextWithEtag(REMOTE_CONFIG_FILE);

      // ---------- 局面 1：远端无配置 ----------
      if (remoteRaw === null || remoteRaw.trim() === '') {
        if (!localHasNodes) {
          console.info('[ConfigSync] 本地与远端均无有效配置');
          return 'in-sync';
        }
        await ensureBaseDirForPush();
        try {
          // If-None-Match: *：仅当远端确实不存在时创建；他机若刚好并发先建了，
          // 服务器返回 412，本轮回退重拉走合并，绝不覆盖他机刚推的配置
          await client.uploadText(REMOTE_CONFIG_FILE, JSON.stringify(localBundle, null, 2), { ifNoneMatch: '*' });
        } catch (e) {
          if (isPushConflict(e) && attempt === 0) continue;
          throw e;
        }
        saveSyncState(localCanonical);
        notify?.('☁️ 云端不存在 kisama.json，已推送本地全量配置', 'success');
        return 'pushed';
      }

      // ---------- 远端损坏自愈 ----------
      let remoteBundle: any;
      try {
        remoteBundle = JSON.parse(remoteRaw);
      } catch {
        if (!localHasNodes) {
          reportWebDavLink('error', '远端配置损坏且本地无节点，需人工处理');
          notify?.('❌ 远端 kisama.json 已损坏且本地无节点配置，需人工处理（坏文件可从 backup 找回）', 'error');
          return 'error';
        }
        // 安全带：坏文件挪入 backup 留档，再用本地配置自愈（修复路径，无条件覆盖）
        await ensureBaseDirForPush();
        try { await client.uploadText(REMOTE_BACKUP_FILE, remoteRaw); } catch { /* 留档失败不阻塞自愈 */ }
        await client.uploadText(REMOTE_CONFIG_FILE, JSON.stringify(localBundle, null, 2));
        saveSyncState(localCanonical);
        notify?.('⚠️ 远端配置已损坏（坏文件已存入 kisama.backup.json），已用本地配置修复', 'info');
        return 'pushed';
      }

      // ---------- 格式门禁 ----------
      if (remoteBundle?.dataType !== 'kisama_full_backup') {
        reportWebDavLink('error', '远端文件不是 Kisama 备份包格式');
        notify?.('❌ 远端 kisama.json 不是 Kisama 全量备份包格式，已中止同步以防误伤', 'error');
        return 'error';
      }

      // ---------- 局面 2：远端有 / 本地无节点 ----------
      if (!localHasNodes) {
        // ☁️ 抑制窗口：应用远端包引发的配置写入不得反向触发新一轮同步
        runSuppressed(() => applyFullBackupBundle(remoteBundle, { fromCloudSync: true }));
        // 应用后从真实落盘结果重建最终包（统一节点时间戳），归一化远端并记账
        const final = buildFullBackupBundle({ forCloudSync: true });
        await ensureBaseDirForPush();
        try {
          await client.uploadText(REMOTE_CONFIG_FILE, JSON.stringify(final, null, 2), { ifMatch: remoteEtag });
        } catch (e) {
          if (isPushConflict(e) && attempt === 0) continue;
          throw e;
        }
        saveSyncState(canonicalize(final));
        notify?.('☁️ 本地暂无节点配置，已从云端拉取并应用', 'success');
        return 'pulled';
      }

      // ---------- 局面 3：双方都有 ----------
      const remoteCanonical = canonicalize(remoteBundle);

      // 快速通道：内容一致，顺手校准账本即可收工
      if (localCanonical === remoteCanonical) {
        saveSyncState(localCanonical);
        return 'in-sync';
      }

      // 安全带：覆盖远端前先把当前远端内容留档一代
      await ensureBaseDirForPush();
      try {
        await client.uploadText(REMOTE_BACKUP_FILE, remoteRaw);
      } catch (e) {
        console.warn('[ConfigSync] 远端留档失败（继续合并，但将失去上一代备份）:', e);
      }

      // 域 2 择主：账本判定本机自上次同步后是否有改动
      const state = loadSyncState();
      const localChanged = state ? state.hash !== localCanonical : true;

      const winner = localChanged ? localBundle : remoteBundle;
      console.info(`[ConfigSync] 设置域归属：${localChanged ? '本机（上次同步后有改动）' : '云端（本机未动过）'}`);

      // 域 1 合并：节点并集
      const mergedNodes = mergeNodesById(nodesListOf(localBundle), nodesListOf(remoteBundle));

      // 域 1.5 🗄️ 回收站并集：双方冻结条目按 id 收拢（去重与「活跃不共存」过滤
      //     由 applyFullBackupBundle 内的 mergeRecycleBin 完成）。
      //     冻结条目同时充当删除墓碑：裁决在 applyFullBackupBundle → importConfig
      //     内执行（deletedAt 新于节点 updatedAt 的节点不复活/从活跃列表移除），
      //     见文件头「删除传播」说明；重建回推后墓碑随包漫游，多机收敛
      const mergedRecycleBin = [
        ...((localBundle.recycleBin as any[]) || []),
        ...((remoteBundle.recycleBin as any[]) || []),
      ];

      // 先应用到本地（☁️ 抑制窗口内：应用动作引发的写入不得反向触发新一轮同步；
      // importConfig 会原样保留未变化的节点，仅对新增/变化节点刷新时间戳）
      runSuppressed(() => applyFullBackupBundle({
        dataType: 'kisama_full_backup',
        version: winner.version ?? '1.1.0',
        nodes: { ...(winner.nodes || {}), nodes: mergedNodes },
        recycleBin: mergedRecycleBin,
        globalSettings: winner.globalSettings,
      }, { fromCloudSync: true }));

      // 再从真实落盘结果重建最终包，推上云端并记账 —— 三方从此完全一致
      const final = buildFullBackupBundle({ forCloudSync: true });
      try {
        await client.uploadText(REMOTE_CONFIG_FILE, JSON.stringify(final, null, 2), { ifMatch: remoteEtag });
      } catch (e) {
        if (isPushConflict(e) && attempt === 0) {
          console.info('[ConfigSync] 推送撞上他机并发写入（412），重拉重合并');
          continue;
        }
        throw e;
      }
      saveSyncState(canonicalize(final));

      notify?.(`🔀 配置已分域合并：节点并集 ${mergedNodes.length} 个 · ${localChanged ? '设置以本机为准' : '设置以云端为准'}`, 'success');
      return 'merged';
    }

    // 两次尝试都撞上并发写入（极端情况，说明另一台机器正在密集推送）：
    // 本轮让行不做任何写入，稍后由调度器重试 / daemon 周期兜底
    console.warn('[ConfigSync] 连续两次推送均遭遇并发冲突（412），本轮让行');
    return 'busy';

  } catch (err: any) {
    console.error('[ConfigSync] 同步失败:', err);
    reportWebDavLink('error', err?.message || String(err));
    notify?.(`云同步失败: ${err.message || err}`, 'error');
    return 'error';
  } finally {
    _running = false;
  }
}

// ☁️ 向触发调度器注册执行器：useNodes / 各组件 / AI executor 的变更点
// 经 scheduleConfigSync() 防抖后汇入这里，变更秒级上云
registerConfigSyncExecutor(() => runConfigSync());
