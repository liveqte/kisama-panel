// src/lib/task-daemon.ts
// 🗄️ 注意：本守护进程只遍历 useNodes().nodes（活跃节点）。
// 回收站（agent_recycle_bin）中冻结的节点不在该列表中，因此永远不会
// 触发这里的脚本任务维护、基础信息同步或任务恢复逻辑。
import { useNodes } from '../composables/useNodes';
import { probeProxyPoolHealth } from './proxy-health';
import { AgentClient, createClientForNode, effectiveNodeDomain } from './agent-client';
import { withRetry, mapWithConcurrency } from './retry';
import { runConfigSync } from './configsync';
import { registerConfigSyncAutoGate } from './config-sync-scheduler';
import { getNodeBackoff, setNodeBackoff, clearNodeBackoff } from './node-backoff';
import { isOnetimeLifecycleLockError, mergeCronTables, mergeOnetimeTables, TASK_MERGE_AGENT_VERSION } from './task-tasks';
import { isVersionAtLeast } from './version';
import type { AgentNode } from '../types';

interface MinimalGlobalConfig {
  ecdsaPrivateKey?: string;
  eciesPrivateKey?: string;
}

// 🎛️ 「后台任务轮询」总开关的持久化键：全局任务中心页脚一键暂停/恢复全部周期轮询。
//    暂停态跨刷新保持——App 挂载时的常规 start() 会被拦截，仅手动恢复或面板开关闭合时重新拉起。
const DAEMON_PAUSED_KEY = 'kisama_task_daemon_paused';

// ⚙️ 「后台轮询」三循环的可调参数（设置-通用设置 / 全局任务中心页脚可调）。
//    设备本地运行态（kisama_task_poll_prefs）：控制的是"这台浏览器"的后台自动行为，
//    已列入导出/云备份排除清单（configsync BUNDLE_EXCLUDED_KEYS + 还原端硬跳过），
//    他机继承会造成无声的停摆/加速，换设备回落默认值才是安全状态（同 paused 键的裁决）。
export interface PollPrefs {
  taskIntervalMin: number;        // 🛡️ 任务维护周期（默认 5 分钟，全局任务中心页脚可调；暂停开关同页）
  probeEnabled: boolean;          // 🔄 节点在线探测轮询开关（手动刷新不受影响）
  probeIntervalMin: number;       // 🔄 节点在线探测周期（默认 10 分钟）
  configSyncEnabled: boolean;     // ☁️ 配置云同步周期轮询开关（总闸：变更驱动防抖/隐藏冲刷一并受管；登录首同步为显式动作不受管）
  configSyncIntervalMin: number;  // ☁️ 配置云同步周期（默认 10 分钟）
}
const POLL_PREFS_KEY = 'kisama_task_poll_prefs';
const DEFAULT_POLL_PREFS: PollPrefs = {
  taskIntervalMin: 5,
  probeEnabled: true,
  probeIntervalMin: 10,
  configSyncEnabled: true,
  configSyncIntervalMin: 10,
};
/** 周期钳制：1..360 分钟整数，非法按字段回落默认（不整包重置，单字段脏数据不牵连其余） */
function clampMin(v: unknown, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 360 ? n : fallback;
}
function readPollPrefs(): PollPrefs {
  try {
    const raw = localStorage.getItem(POLL_PREFS_KEY);
    if (!raw) return { ...DEFAULT_POLL_PREFS };
    const p = JSON.parse(raw) as Partial<PollPrefs> | null;
    if (!p || typeof p !== 'object') return { ...DEFAULT_POLL_PREFS };
    return {
      taskIntervalMin: clampMin(p.taskIntervalMin, DEFAULT_POLL_PREFS.taskIntervalMin),
      probeEnabled: p.probeEnabled !== false,
      probeIntervalMin: clampMin(p.probeIntervalMin, DEFAULT_POLL_PREFS.probeIntervalMin),
      configSyncEnabled: p.configSyncEnabled !== false,
      configSyncIntervalMin: clampMin(p.configSyncIntervalMin, DEFAULT_POLL_PREFS.configSyncIntervalMin),
    };
  } catch { return { ...DEFAULT_POLL_PREFS }; }
}

class TaskDaemon {
  private taskTimer: number | null = null;
  private syncTimer: number | null = null;
  private configSyncTimer: number | null = null;

  // 💡 按节点 ID 的失败退却状态存于共享模块 node-backoff.ts（内存态，刷新页面自动归零）：
  //    手动同步成功也要清退避，故不能作为本类私有状态（useNodes 不可反向依赖本模块）

  // 💡 会话客户端缓存：getBaseInfo 建立的会话在 TTL 内跨轮复用，
  //    例行维护不再每轮重复握手；请求失败时丢弃缓存、重新握手重试。
  //    记录创建时的实际连接域名：shz 节点隧道地址轮换后按域名快照失效
  private clientCache = new Map<string, { client: AgentClient; cachedAt: number; domain: string }>();

  // 💡 单飞锁：setInterval 不等待上一轮完成，锁防止请求跨轮堆积、占满浏览器连接池
  private taskMaintenanceRunning = false;
  private nodeSyncRunning = false;
  private configSyncRunning = false;

  // 💡 欠账驱动调度：周期 tick 只「查账」——now - lastRunAt ≥ 各自门槛才执行，发起即记账，
  //    hidden 跳过不记账（欠账持续累计）。节流唤醒、冻结恢复的积压 tick、切回补跑
  //    共用同一判据，任何唤醒形态至多放行一轮（配合单飞锁双保险）
  private lastTaskMaintenanceAt = 0;
  private lastNodeSyncAt = 0;
  // ☁️ 上次配置云同步发起时间：切回补跑的欠账判据（云同步只 1 次 GET，
  //    补拉门槛远小于节点探测——后者一轮要对全部节点发起真实连接）
  private lastConfigSyncAt = 0;

  // 💡 启动错峰的三个初始 setTimeout 句柄（按职责拆分：面板「后台轮询」开关只停任务维护那个），
  //    stop() 时一并取消，避免启动后数秒内 stop 仍触发一轮完整任务
  private taskBootTimer: number | null = null;
  private syncBootTimer: number | null = null;
  private configBootTimer: number | null = null;

  // 💡 唤醒分化：立探只摸离线节点（不推进探测轮时钟，1 分钟后的全量欠账补跑照常可判），
  //    与 runNodeSync 共用 nodeSyncRunning/本锁双闸互斥；欠账补跑 timer 句柄随唤醒重置
  private wakeOfflineProbeRunning = false;
  private nodeCatchupTimer: number | null = null;

  private visibilityHandler: (() => void) | null = null;

  // 🎛️ 面板「后台任务轮询」开关：暂停时 start() 直接跳过，全部周期轮询保持关闭。
  //    内存态在 start() 入口与 localStorage 对账（覆盖冷启动/模块热重载两种场景）。
  private paused = false;

  constructor() {
    // ⚙️ 云同步轮询开关注册为「变更驱动云同步」总闸：调度器 fire / hidden 冲刷时查询，
    //    关闭即静默丢弃（防抖不重试）；重新开启由启动即拉(0)补齐关闭期间的变更对齐。
    //    登录首同步是显式动作，直接调执行器，不经本闸（config-sync-scheduler 保持零依赖叶）
    registerConfigSyncAutoGate(() => this.prefs.configSyncEnabled);
  }

  // ⚙️ 可调轮询参数（设置-通用设置 / 任务中心页脚保存后经 applyPollPrefs 即时生效；
  //    start() 入口对账 localStorage，覆盖冷启动与模块热重载）
  private prefs: PollPrefs = readPollPrefs();
  private readonly CONFIG_SYNC_VISIBLE_CATCHUP_MS = 2 * 60 * 1000; // ☁️ 切回标签页的补拉欠账门槛（固定 2 分钟，< 任一可调周期）
  private readonly WAKE_NODE_CATCHUP_DELAY_MS = 60 * 1000; // 🔄 回前台 1 分钟后才补全量探测欠账（立即只摸离线，不打扰）
  private readonly BACKOFF_MAX_MS = 12 * 60 * 60 * 1000; // 最长退却12小时
  private readonly CLIENT_TTL_MS = 9 * 60 * 1000; // 会话缓存约覆盖两轮维护周期
  private readonly MAX_CONCURRENCY = 4; // 节点并发上限，避免打满浏览器并发连接
  // 🚧 旧版 Java（<0.7.2）生命周期闩锁告警去重：key = nodeId@version，避免每轮维护刷屏
  private readonly lifecycleLockWarned = new Set<string>();

  // 📐 可调周期的毫秒换算速查（欠账查账门槛 / 逐节点新鲜度门禁 / interval 节拍共源）
  private get taskIntervalMs(): number { return this.prefs.taskIntervalMin * 60_000; }
  private get probeIntervalMs(): number { return this.prefs.probeIntervalMin * 60_000; }
  private get configIntervalMs(): number { return this.prefs.configSyncIntervalMin * 60_000; }

  public start() {
    // 🎛️ 面板「后台轮询」开关处于暂停：仅任务维护循环不启动；
    //    节点探测与配置云同步由各自 pollPrefs 开关管辖（默认开，设置-通用设置可调）
    this.paused = this.readPaused();
    if (this.paused) {
      console.log('🎛️ [TaskDaemon] 任务维护轮询已由面板开关暂停（探测/云同步照常启动）');
    }
    this.ensureTaskLoop();
    this.ensureSyncLoop();
    this.ensureConfigLoop();

    // 💡 回到前台的欠账补跑（唤醒分化，不让整轮探测打扰刚回前台的页面）：
    //   - 📴 节点探测：只立即重探「离线」节点（status==='offline'，与筛选栏「离线」分段、
    //     手动「📡 只刷新离线主机」同口径；无离线节点直接短路，一条请求都不发）——
    //     这是用户回到面板最想立刻确认的一批。该轮独立于 lastNodeSyncAt 记账（不推进
    //     探测轮时钟），1 分钟后的全量欠账补跑照常按「距上次发起 ≥ 完整周期」查账自决，
    //     未欠账则零动作；多次唤醒会重置分钟计时（连续频繁切窗期间不打扰）
    //   - 任务维护：门槛=完整周期，立即查账放行一轮；
    //   - ☁️ 配置云同步：单独 2 分钟补跑门槛（补拉只 1 次 GET，几 KB，让分叉窗口尽量小）。
    //   后台被冻结期间欠账照常累计，回来一次补齐动过的部分
    //   （任务维护此前不在补跑清单——后台/冻结挂起期间丢失恢复完全停摆，本版补上该缺口）
    if (typeof document !== 'undefined' && !this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState !== 'visible') return;
        this.runWakeOfflineProbe();
        this.armDeferredNodeCatchup();
        this.runTaskMaintenance();
        this.runConfigSyncJob(this.CONFIG_SYNC_VISIBLE_CATCHUP_MS);
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  /**
   * 📴 回前台立即重探离线节点：复用 useNodes.syncOfflineNodes（与手动「📡 只刷新离线主机」
   * 同一条路：目标收窄 status==='offline'，在线主机零打扰，内部自带 probeProxyPoolHealth
   * 预热＋并发限制 4＋单节点重试 1 次＋状态页合批推送；无离线节点短路返回零请求）。
   * 不走 runNodeSync 的退却门禁——离线节点多半正带失败退却，等下轮重试会错过"刚被唤醒
   * 想立刻确认"的场景；本动作也不碰退却账本（成功/失败状态均回写，退避曲线仍由例行轮管理）。
   * 与常规轮共用 nodeSyncRunning 单飞锁防并发堆积；gate 探测开关（关探测＝状态停在本地缓存，
   * 与旧 wake 行为一致）。
   */
  private async runWakeOfflineProbe() {
    if (!this.prefs.probeEnabled || this.wakeOfflineProbeRunning || this.nodeSyncRunning || this.isPageHidden()) return;
    this.wakeOfflineProbeRunning = true;
    try {
      const { syncOfflineNodes } = useNodes();
      const { success, total } = await syncOfflineNodes();
      if (total > 0) console.log(`📴 [TaskDaemon] 回前台立即重探离线节点: ${success}/${total}`);
    } catch (e) {
      console.error('[TaskDaemon] 回前台离线节点重探异常:', e);
    } finally {
      this.wakeOfflineProbeRunning = false;
    }
  }

  /**
   * 🔄 回前台 1 分钟后才补全量探测欠账：延后而非立即，避免整轮探测（对全部欠账节点发真实
   * 连接）刚回前台就开跑打扰页面。每次唤醒重置计时（连续切窗期间只认最后一次）；
   * 到点交回 runNodeSync 的欠账查账（≥ 完整周期才动，未欠账到此即止、不记账）。
   * 立探轮只摸离线节点不记账，因此该补跑不会被立探轮误判为"刚跑过"。
   */
  private armDeferredNodeCatchup() {
    if (!this.prefs.probeEnabled) return;
    if (this.nodeCatchupTimer) { clearTimeout(this.nodeCatchupTimer); this.nodeCatchupTimer = null; }
    this.nodeCatchupTimer = window.setTimeout(() => {
      this.nodeCatchupTimer = null;
      void this.runNodeSync();
    }, this.WAKE_NODE_CATCHUP_DELAY_MS);
  }

  /** 任务维护循环（受面板「后台轮询」开关 + 可调周期管辖）：已启动则幂等跳过。
   *  boot=false：改周期重排节拍用——不安排错峰 force 首跑（调间距不应立刻触发一轮） */
  private ensureTaskLoop(boot = true) {
    if (this.paused || this.taskTimer) return;
    console.log(`🛡️ [TaskDaemon] 任务守护进程已启动，周期: ${this.prefs.taskIntervalMin}分钟`);
    if (boot) {
      this.taskBootTimer = window.setTimeout(() => {
        this.runTaskMaintenance(true);
      }, 10000);
    }

    this.taskTimer = window.setInterval(() => {
      this.runTaskMaintenance();
    }, this.taskIntervalMs);
  }

  /** 仅停止任务维护循环——节点探测同步与云配置同步两条循环由各自 pollPrefs 开关管辖 */
  private stopTaskLoop() {
    if (this.taskBootTimer) { clearTimeout(this.taskBootTimer); this.taskBootTimer = null; }
    if (this.taskTimer) { clearInterval(this.taskTimer); this.taskTimer = null; }
  }

  /** 🔄 节点在线探测循环（pollPrefs.probeEnabled 管辖）：已启动则幂等跳过。boot=false 为改周期重排节拍 */
  private ensureSyncLoop(boot = true) {
    if (!this.prefs.probeEnabled || this.syncTimer) return;
    console.log(`🔄 [TaskDaemon] 节点同步进程已启动，周期: ${this.prefs.probeIntervalMin}分钟`);
    if (boot) {
      this.syncBootTimer = window.setTimeout(() => {
        this.runNodeSync(true);
      }, 20000);
    }

    this.syncTimer = window.setInterval(() => {
      this.runNodeSync();
    }, this.probeIntervalMs);
  }

  private stopSyncLoop() {
    if (this.syncBootTimer) { clearTimeout(this.syncBootTimer); this.syncBootTimer = null; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
  }

  /** ☁️ 配置云同步循环（pollPrefs.configSyncEnabled 管辖）：已启动则幂等跳过。boot=false 为改周期重排节拍 */
  private ensureConfigLoop(boot = true) {
    if (!this.prefs.configSyncEnabled || this.configSyncTimer) return;
    console.log(`☁️ [TaskDaemon] 配置云同步进程已启动，周期: ${this.prefs.configSyncIntervalMin}分钟`);
    if (boot) {
      this.configBootTimer = window.setTimeout(() => {
        this.runConfigSyncJob(0);
      }, 5000); // ☁️ 启动即拉（欠账门槛 0，无条件执行）：打开面板数秒内先对齐云端一次（仅 1 次 GET，
      // 与节点探测的初始化无资源冲突；心跳已不污染内容指纹，早跑无副作用）
    }

    this.configSyncTimer = window.setInterval(() => {
      this.runConfigSyncJob();
    }, this.configIntervalMs);
  }

  private stopConfigLoop() {
    if (this.configBootTimer) { clearTimeout(this.configBootTimer); this.configBootTimer = null; }
    if (this.configSyncTimer) { clearInterval(this.configSyncTimer); this.configSyncTimer = null; }
  }

  public stop() {
    this.stopTaskLoop();
    this.stopSyncLoop();
    this.stopConfigLoop();
    if (this.nodeCatchupTimer) { clearTimeout(this.nodeCatchupTimer); this.nodeCatchupTimer = null; }
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    this.clientCache.clear();
    console.log('🛑 [TaskDaemon] 所有后台守护进程已停止');
  }

  /** 面板「后台任务轮询」开关当前是否处于暂停态（跨刷新持久化） */
  public isPaused(): boolean {
    return this.paused;
  }

  /**
   * 🎛️ 面板一键切换「任务维护轮询」的暂停/恢复（只影响任务相关的定时轮询）：
   *  - 暂停 → 仅停任务维护循环（5 分钟例行核对节点任务 + 远端丢失恢复）；
   *    节点 baseinfo 在线探测同步（10 分钟）与配置云同步（10 分钟）照常运行；
   *  - 恢复 → start() 幂等拉起全部循环（任务维护走启动错峰 10s 后 force 首跑 + 周期节拍）；
   *    可见性欠账补跑覆盖全部三条（维护/探测门槛=完整周期，云同步=2 分钟）。
   *  状态写入 localStorage：暂停期间刷新页面/重开面板，任务维护循环也保持关闭。
   */
  public setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    try {
      if (paused) localStorage.setItem(DAEMON_PAUSED_KEY, '1');
      else localStorage.removeItem(DAEMON_PAUSED_KEY);
    } catch { /* 存储不可用时仅本次会话生效 */ }
    if (paused) {
      this.stopTaskLoop();
      console.log('🎛️ [TaskDaemon] 面板已暂停任务维护轮询（节点探测/云配置同步照常）');
    } else {
      console.log('🎛️ [TaskDaemon] 面板已恢复任务维护轮询');
      this.start();
    }
  }

  private readPaused(): boolean {
    try {
      return localStorage.getItem(DAEMON_PAUSED_KEY) === '1';
    } catch {
      return false;
    }
  }

  /** ⚙️ 当前生效的后台轮询参数（UI 初始化读取用，返回副本） */
  public getPollPrefs(): PollPrefs {
    return { ...this.prefs };
  }

  /**
   * ⚙️ 应用「后台轮询」可调参数（设置-通用设置保存 / 全局任务中心页脚调周期 的共同入口）：
   * 钳制归一 → 持久化（best-effort）→ 即时重启受影响循环；欠账时间戳跨调整保留。
   *  - 周期变化：仅重排 interval，下一新节拍生效（不做 force 首跑——调间距不应立刻触发一轮）；
   *  - 开关翻转：关 → 停对应循环；开 → 错峰 force 首跑恢复循环（探测逐节点新鲜度门禁会
   *    自动跳过刚探测过的，云同步启动即拉补齐关闭期间积压的变更）；
   *  - ☁️ 云同步开关是变更驱动通道的总闸（gate 注册于 config-sync-scheduler，含 hidden 冲刷）。
   */
  public applyPollPrefs(partial: Partial<PollPrefs>) {
    const prev = this.prefs;
    const merged: PollPrefs = {
      taskIntervalMin: clampMin(partial.taskIntervalMin ?? prev.taskIntervalMin, DEFAULT_POLL_PREFS.taskIntervalMin),
      probeEnabled: partial.probeEnabled ?? prev.probeEnabled,
      probeIntervalMin: clampMin(partial.probeIntervalMin ?? prev.probeIntervalMin, DEFAULT_POLL_PREFS.probeIntervalMin),
      configSyncEnabled: partial.configSyncEnabled ?? prev.configSyncEnabled,
      configSyncIntervalMin: clampMin(partial.configSyncIntervalMin ?? prev.configSyncIntervalMin, DEFAULT_POLL_PREFS.configSyncIntervalMin),
    };
    this.prefs = merged;
    try {
      localStorage.setItem(POLL_PREFS_KEY, JSON.stringify(merged));
    } catch { /* 存储不可用时仅本次会话生效 */ }
    console.log('⚙️ [TaskDaemon] 后台轮询参数已应用:', merged);

    // 🛡️ 任务维护只可调周期（暂停/恢复走 setPaused）；进行中才需重排
    if (merged.taskIntervalMin !== prev.taskIntervalMin && this.taskTimer) {
      this.stopTaskLoop();
      this.ensureTaskLoop(false);
    }
    // 🔄 探测：开关翻转停/拉起；纯周期变化仅重排节拍
    if (merged.probeEnabled !== prev.probeEnabled) {
      this.stopSyncLoop();
      if (merged.probeEnabled) this.ensureSyncLoop();
    } else if (merged.probeIntervalMin !== prev.probeIntervalMin && this.syncTimer) {
      this.stopSyncLoop();
      this.ensureSyncLoop(false);
    }
    // ☁️ 云同步：同上；重新开启时用启动即拉补齐关闭期间积压的变更
    if (merged.configSyncEnabled !== prev.configSyncEnabled) {
      this.stopConfigLoop();
      if (merged.configSyncEnabled) this.ensureConfigLoop();
    } else if (merged.configSyncIntervalMin !== prev.configSyncIntervalMin && this.configSyncTimer) {
      this.stopConfigLoop();
      this.ensureConfigLoop(false);
    }
  }

  /** 页面处于后台标签页时跳过本轮（分级后台策略：仅任务维护/节点探测使用，云同步豁免），避免白白打满所有节点 */
  private isPageHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  /**
   * 取节点的会话客户端：TTL 内直接复用已握手的 client，
   * 过期或无缓存则新建并 getBaseInfo 建立会话（后续写入类请求依赖会话）
   */
  private async getClient(node: AgentNode, globalConfig?: MinimalGlobalConfig): Promise<AgentClient> {
    const cached = this.clientCache.get(node.id);
    if (cached && Date.now() - cached.cachedAt < this.CLIENT_TTL_MS) {
      // 🔄 shz 节点隧道地址轮换（resolvedUrl 变化）后旧缓存客户端指向失效地址，按域名快照丢弃重建
      if (cached.domain === effectiveNodeDomain(node)) {
        return cached.client;
      }
      this.clientCache.delete(node.id);
    }
    const domain = effectiveNodeDomain(node);
    const client = createClientForNode(node, globalConfig);
    await client.getBaseInfo();
    this.clientCache.set(node.id, { client, cachedAt: Date.now(), domain });
    return client;
  }

  /**
   * ⚡ 新增：中传代理站点池自动化动态洗牌与健康嗅探
   * 已抽离至共享模块 proxy-health.ts，single-flight + 冷却期避免与手动刷新/全部同步重复探测
   */
  private async refreshProxyPoolHealth(): Promise<void> {
    try {
      await probeProxyPoolHealth();
    } catch (e) {
      console.error('[TaskDaemon] 自动维护中传站点池失败:', e);
    }
  }

  // ==================== 任务 3：配置云同步 (10分钟) ====================
  /**
   * ☁️ 定时配置同步：委托 configsync 引擎自动识别三种局面
   * （远端缺失推送 / 本地缺失拉取 / 双方分域合并）。
   * 静默运行：不传 notify，仅 console 记录；未登录时引擎内部直接跳过。
   * 欠账查账：距上次发起 < minGapMs 则 no-op，调用方各传各的门槛——
   * 周期 tick 传默认完整周期；切回补跑传 2 分钟；启动错峰首跑传 0（启动即拉）。
   * 分级后台：云同步一轮仅 1 次 GET（几 KB），后台未冻结时 tick 醒来照常查账执行，
   * 不走 isPageHidden 豁免（与任务维护/节点探测不同）——后台也能更新，前台欠账更少。
   * pollPrefs.configSyncEnabled 关闭时静默跳过（总闸同时管变更驱动通道，注册于 config-sync-scheduler）。
   */
  private async runConfigSyncJob(minGapMs: number = this.configIntervalMs) {
    if (!this.prefs.configSyncEnabled || this.configSyncRunning || Date.now() - this.lastConfigSyncAt < minGapMs) return;
    this.configSyncRunning = true;
    this.lastConfigSyncAt = Date.now();
    try {
      const outcome = await runConfigSync();
      if (outcome !== 'in-sync' && outcome !== 'no-login' && outcome !== 'busy') {
        console.log(`[TaskDaemon] 定时配置云同步完成: ${outcome}`);
      }
    } catch (e) {
      console.error('[TaskDaemon] 定时配置云同步异常:', e);
    } finally {
      this.configSyncRunning = false;
    }
  }

  // ==================== 任务 1：同步节点基础信息 (10分钟) ====================
  /**
   * 💡 欠账查账：距上次发起 ≥ 一个完整轮询周期（可调，默认 10 分钟）才执行——轮级门槛只是第一道粗筛，
   * 节流唤醒/切回补跑/冻结恢复的积压 tick 共用判据，至多放行一轮。
   * 回前台分化：立探轮只摸离线节点（runWakeOfflineProbe，不记账），全量欠账补跑由
   * armDeferredNodeCatchup 延后 1 分钟唤起本方法、仍按本门槛查账自决。
   * 逐节点新鲜度门禁：lastConnected（随节点持久化的最后成功探测时刻，含手动刷新写入）
   * 距今 < 轮询周期的节点直接跳过——刷新后的错峰首跑对"刚同步过"的节点零请求。
   * 分级后台：isPageHidden 期间本轮直接跳过且不记账（欠账累计到切回时补）；
   * 启动错峰首跑 force 直通轮级查账（逐节点门禁照常生效）。
   */
  private async runNodeSync(force = false) {
    if (!this.prefs.probeEnabled || this.nodeSyncRunning || this.isPageHidden()) return;
    if (!force && Date.now() - this.lastNodeSyncAt < this.probeIntervalMs) return;
    this.nodeSyncRunning = true;
    this.lastNodeSyncAt = Date.now();
    try {
      // 💡 执行前，先过一遍中传站健康洗牌
      await this.refreshProxyPoolHealth();

      const { nodes, syncNodeBaseInfo } = useNodes();
      const nodeList = nodes.value;
      if (nodeList.length === 0) return;

      const now = Date.now();
      let eligibleCount = 0;
      let successCount = 0;
      let skipCount = 0;
      let freshSkipCount = 0;

      console.log(`[TaskDaemon] 开始节点同步检查 (共${nodeList.length}个节点)...`);

      await mapWithConcurrency(nodeList, this.MAX_CONCURRENCY, async (node) => {
        // 💡 逐节点新鲜度门禁：上次成功探测（lastConnected，随节点持久化）距今不足一个
        //    轮询周期则跳过——刷新后的错峰首跑/切回补跑对"刚同步过"的节点零请求，
        //    手动刷新成功的劳动跨刷新被尊重。只有成功才写 lastConnected（失败不写），
        //    所以该门禁天然不会吞掉失败/中断轮的节点；从未探测（无记录）视为欠账必探
        if (node.lastConnected && now - node.lastConnected < this.probeIntervalMs) {
          freshSkipCount++;
          return;
        }

        // 检查退却：尚未到达下一次重试时间则跳过
        const backoff = getNodeBackoff(node.id);
        if (backoff && now < backoff.nextRetryAt) {
          skipCount++;
          return;
        }

        eligibleCount++;
        try {
          await withRetry(() => syncNodeBaseInfo(node.id), {
            retries: 1,
            delayMs: 800,
            onRetry: () => console.warn(`[TaskDaemon] 节点 [${node.name}] 首次同步失败，800ms 后重试...`),
          });
          // 同步成功 → 清除退却记录
          clearNodeBackoff(node.id);
          successCount++;
        } catch {
          // 二次重试依旧失败 → 指数退却 (1min, 2min, 4min, 8min ... 封顶12h)
          const failures = (getNodeBackoff(node.id)?.failures || 0) + 1;
          const delay = Math.min(Math.pow(2, failures - 1) * 60 * 1000, this.BACKOFF_MAX_MS);
          setNodeBackoff(node.id, failures, Date.now() + delay);
          console.warn(
            `[TaskDaemon] 节点 [${node.name}] 同步失败，第${failures}次，` +
            `${delay / 60000}分钟后重试`
          );
        }
      });

      console.log(
        `[TaskDaemon] 节点同步完成: ${successCount}/${eligibleCount} 个节点在线` +
        (freshSkipCount > 0 ? ` (跳过${freshSkipCount}个刚刷新节点)` : '') +
        (skipCount > 0 ? ` (跳过${skipCount}个退却中节点)` : '')
      );
    } finally {
      this.nodeSyncRunning = false;
    }
  }

  // ==================== 任务 2：维护节点脚本任务 (5分钟) ====================
  /**
   * 🛡️ 欠账查账：距上次发起 ≥ 一个完整轮询周期（可调，默认 5 分钟）才执行，周期 tick 退化为查表。
   * 切回补跑共用同一判据（补上此前「本就不在补跑清单」的缺口：后台/冻结挂起期间
   * 丢失恢复完全停摆，回来要干等下一节拍）。
   * 分级后台与节点探测一致：isPageHidden 期间跳过且不记账；启动错峰首跑 force 直通。
   */
  private async runTaskMaintenance(force = false) {
    // 🎛️ 暂停总闸：切回补跑也算任务维护轮询，暂停面板轮询时不因 visibility 补跑破例
    if (this.paused || this.taskMaintenanceRunning || this.isPageHidden()) return;
    if (!force && Date.now() - this.lastTaskMaintenanceAt < this.taskIntervalMs) return;
    this.taskMaintenanceRunning = true;
    try {
      // 💡 执行前，先过一遍中传站健康洗牌
      await this.refreshProxyPoolHealth();

      const { nodes, globalConfig } = useNodes();
      const nodeList = nodes.value;
      // 💡 ✨【核心新增】：仅对在线且非 PHP 探针的节点进行例行脚本任务检查
      // 跳过离线/错误节点，避免产生不必要的连接错误日志
      const maintainableNodes = nodeList.filter(node => {
        if (node.status !== 'online') return false;
        return !node.baseinfo?.version?.toLowerCase().includes('php');
      });
      if (maintainableNodes.length === 0) return;

      console.log(`[TaskDaemon] 开始对 ${maintainableNodes.length} 个在线节点进行例行脚本任务检查...`);

      await mapWithConcurrency(maintainableNodes, this.MAX_CONCURRENCY, (node) =>
        this.maintainNode(node, globalConfig.value)
      );
    } finally {
      this.taskMaintenanceRunning = false;
    }
  }

  /**
   * 维护单个节点：按三分支对账节点任务（会话客户端走 TTL 缓存；
   * 失败视为会话可能过期，丢弃缓存重新握手后立刻重试一轮）。
   *  ① tasksPendingSync（全版本）：面板离线改动绝对优先——整表硬推本地两表，
   *     成功后采纳回显并清标记；失败保留标记下轮重试。这是「离线编辑自动下发」的主路径。
   *     🚧 旧版 Java <0.7.2 会用 400 生命周期闩锁拒绝启动任务表（节点在线，不是离线）：
   *     该表保留待同步并只告警一次，定时任务照常下发，不触发丢弃会话/重握手。
   *  ② agent ≥0.6.2（任务元数据行契约）：fetch 双表 → 任务 ID 感知双向合并
   *     （同任务按修改时间戳裁决、不同任务并集、停用仓库拦截）→ 有节点侧内容差异才 POST
   *     对应表、有镜像侧差异才 updateNode（推给节点失败的表不回写镜像，下轮重试）。
   *     0.5.7 起节点任务持久化导致远端几乎永远非空，旧「仅全空回灌」永远轮不到——
   *     合并分支让面板新修改的任务在该场景下也能自动下发。
   *  ③ agent <0.6.2：现状原样——仅远端该表为空而本地非空时整表回灌（丢失恢复）。
   */
  private async maintainNode(node: AgentNode, globalConfig?: MinimalGlobalConfig): Promise<void> {
    const reconcile = async (client: AgentClient) => {
      const { updateNode } = useNodes();
      const localOt = node.onetimeTasks || [];
      const localCt = node.cronTasks || {};

      // ① 待同步硬推：离线期间的增删改是最新意图，整表下发（全版本生效）
      //    🚧 启动/定时分表下发：旧版 Java（<0.7.2）会用 400 生命周期闩锁拒绝启动任务表，
      //    节点其实在线——不能让它把整轮维护打成「请求失败」而丢弃会话缓存重握手。
      if (node.tasksPendingSync) {
        let onetimeEcho: string[] | null = null;
        try {
          const resOt = await client.setOneTimeTasks(localOt);
          onetimeEcho = resOt.tasks || localOt;
        } catch (e: any) {
          if (!isOnetimeLifecycleLockError(e)) throw e;
          this.warnOnetimeLifecycleLock(node, '待同步启动任务');
        }
        const resCt = await client.setCronTasks(localCt);
        const patch: Partial<AgentNode> = { cronTasks: resCt.tasks || localCt };
        if (onetimeEcho) {
          patch.onetimeTasks = onetimeEcho;
          patch.tasksPendingSync = false;
          this.clearLifecycleLockWarn(node.id);
          console.log(`✅ [TaskDaemon] 节点 [${node.name}] 待同步任务已整表推送（离线改动上送）`);
        } else {
          // 启动任务仍待同步（代理升级后本分支自动重试）；定时任务已下发成功
          patch.onetimeTasks = localOt;
          patch.tasksPendingSync = true;
        }
        updateNode(node.id, patch);
        return;
      }

      const [otRes, ctRes] = await Promise.all([
        client.getOneTimeTasks().catch(() => null),
        client.getCronTasks().catch(() => null)
      ]);

      // ③ 旧版 agent：维持「远端该表为空而本地非空才回灌」的旧契约
      if (!isVersionAtLeast(node.baseinfo?.version, TASK_MERGE_AGENT_VERSION)) {
        if (otRes) await this.restoreOnetimeIfLost(client, node, otRes.tasks || []);
        if (ctRes) await this.restoreCronIfLost(client, node, ctRes.tasks || {});
        return;
      }

      // ② ID 感知双向合并：先逐表裁决，再按内容差异决定 POST / updateNode
      const ot = otRes ? mergeOnetimeTables(localOt, otRes.tasks || [], node.disabledOnetimeTasks) : null;
      const ct = ctRes ? mergeCronTables(localCt, ctRes.tasks || {}, node.disabledCronTasks) : null;

      let patch: Partial<AgentNode> = {};
      let otPushOk = true;
      let ctPushOk = true;
      let otLocked = false;
      if (ot?.nodeChanged) {
        try {
          await client.setOneTimeTasks(ot.onetime);
        } catch (e: any) {
          otPushOk = false;
          if (isOnetimeLifecycleLockError(e)) {
            otLocked = true;
            this.warnOnetimeLifecycleLock(node, '合并结果');
          } else {
            console.error(`❌ [TaskDaemon] 节点 [${node.name}] 启动任务合并结果推送失败:`, e?.message || e);
          }
        }
      }
      if (ct?.nodeChanged) {
        try {
          await client.setCronTasks(ct.cron);
        } catch (e: any) {
          ctPushOk = false;
          console.error(`❌ [TaskDaemon] 节点 [${node.name}] 定时任务合并结果推送失败:`, e?.message || e);
        }
      }
      // 推送成功的表才允许回写镜像（失败的留下轮重试，避免镜像先漂走）
      if (ot?.mirrorChanged && (!ot.nodeChanged || otPushOk)) patch.onetimeTasks = ot.onetime;
      if (ct?.mirrorChanged && (!ct.nodeChanged || ctPushOk)) patch.cronTasks = ct.cron;
      // 🚧 闩锁拒绝：节点表未更新，但本地合并结果就是最新意图 → 落镜像 + 待同步，
      //    下一轮走 ① 整表重试；代理升级到 0.7.2+ 后自动推送成功。
      if (otLocked) {
        patch.onetimeTasks = ot!.onetime;
        patch.tasksPendingSync = true;
      }
      if (Object.keys(patch).length > 0) updateNode(node.id, patch);

      const stats = {
        adopted: (ot?.adopted || 0) + (ct?.adopted || 0),
        pushed: (ot?.pushed || 0) + (ct?.pushed || 0),
        conflicts: (ot?.conflicts || 0) + (ct?.conflicts || 0),
        suppressed: (ot?.suppressed || 0) + (ct?.suppressed || 0)
      };
      if (ot?.nodeChanged || ct?.nodeChanged || ot?.mirrorChanged || ct?.mirrorChanged) {
        console.log(
          `🔀 [TaskDaemon] 节点 [${node.name}] 任务双向合并：采纳远端 ${stats.adopted} 条、` +
          `下发本地 ${stats.pushed} 条、停用拦截 ${stats.suppressed} 条、冲突按修改时间裁决 ${stats.conflicts} 条`
        );
      }
    };

    try {
      const client = await this.getClient(node, globalConfig);
      await reconcile(client);
    } catch (err: any) {
      // 🚧 旧版 Java 闩锁是「已知业务围栏」，不是连接故障：保留会话，绝不重握手
      if (isOnetimeLifecycleLockError(err)) {
        this.warnOnetimeLifecycleLock(node, '任务维护');
        return;
      }
      console.warn(`[TaskDaemon] 节点 [${node.name}] 本轮维护失败 (${err?.message || err})，丢弃会话缓存重试...`);
      this.clientCache.delete(node.id);
      try {
        const freshClient = await this.getClient(node, globalConfig);
        await reconcile(freshClient);
      } catch (retryErr: any) {
        if (isOnetimeLifecycleLockError(retryErr)) {
          this.warnOnetimeLifecycleLock(node, '任务维护');
          return;
        }
        this.clientCache.delete(node.id);
        console.error(`[TaskDaemon] 节点 [${node.name}] 维护请求失败:`, retryErr?.message || retryErr);
      }
    }
  }

  /**
   * 🚧 旧版 Java（<0.7.2）生命周期闩锁：节点在线，但拒绝 POST /api/task/onetime 热更新。
   * 同一节点+版本只告警一次，避免每轮维护刷屏；升级代理后由 clearLifecycleLockWarn 清账。
   */
  private warnOnetimeLifecycleLock(node: AgentNode, scene: string) {
    const key = `${node.id}@${node.baseinfo?.version || '?'}`;
    if (this.lifecycleLockWarned.has(key)) return;
    this.lifecycleLockWarned.add(key);
    console.warn(
      `🚧 [TaskDaemon] 节点 [${node.name}] ${scene}未下发：Java/Java11 代理 < 0.7.2 已在本生命周期执行过启动任务，` +
      '任务表暂不支持热更新（节点在线，非离线）；本地镜像与待同步标记保留，升级代理到 0.7.2+ 后自动推送'
    );
  }

  private clearLifecycleLockWarn(nodeId: string) {
    for (const key of [...this.lifecycleLockWarned]) {
      if (key.startsWith(`${nodeId}@`)) this.lifecycleLockWarned.delete(key);
    }
  }

  /** 旧版 agent 的丢失恢复：远端启动任务为空而本地非空 → 整表回灌 */
  private async restoreOnetimeIfLost(client: AgentClient, node: AgentNode, remoteTasks: string[]) {
    const localTasks = node.onetimeTasks || [];
    if (remoteTasks.length === 0 && localTasks.length > 0) {
      console.log(`⚠️ [TaskDaemon] 节点 [${node.name}] 远程启动任务丢失，正在恢复...`);
      try {
        await client.setOneTimeTasks(localTasks);
        console.log(`✅ [TaskDaemon] 节点 [${node.name}] 启动任务恢复成功！`);
      } catch (e: any) {
        if (isOnetimeLifecycleLockError(e)) {
          this.warnOnetimeLifecycleLock(node, '丢失恢复');
        } else {
          console.error(`❌ [TaskDaemon] 节点 [${node.name}] 启动任务恢复失败:`, e.message);
        }
      }
    }
  }

  /** 旧版 agent 的丢失恢复：远端定时任务为空而本地非空 → 整表回灌 */
  private async restoreCronIfLost(client: AgentClient, node: AgentNode, remoteTasks: Record<string, string>) {
    const localTasks = node.cronTasks || {};
    if (Object.keys(remoteTasks).length === 0 && Object.keys(localTasks).length > 0) {
      console.log(`⚠️ [TaskDaemon] 节点 [${node.name}] 远程定时任务丢失，正在恢复...`);
      try {
        await client.setCronTasks(localTasks);
        console.log(`✅ [TaskDaemon] 节点 [${node.name}] 定时任务恢复成功！`);
      } catch (e: any) {
        console.error(`❌ [TaskDaemon] 节点 [${node.name}] 定时任务恢复失败:`, e.message);
      }
    }
  }
}

export const taskDaemon = new TaskDaemon();
