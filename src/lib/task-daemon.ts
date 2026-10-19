// src/lib/task-daemon.ts
// 🗄️ 注意：本守护进程只遍历 useNodes().nodes（活跃节点）。
// 回收站（agent_recycle_bin）中冻结的节点不在该列表中，因此永远不会
// 触发这里的脚本任务维护、基础信息同步或任务恢复逻辑。
import { useNodes } from '../composables/useNodes';
import { probeProxyPoolHealth } from './proxy-health';
import { AgentClient, createClientForNode, effectiveNodeDomain } from './agent-client';
import { withRetry, mapWithConcurrency } from './retry';
import { runConfigSync } from './configsync';
import { getNodeBackoff, setNodeBackoff, clearNodeBackoff } from './node-backoff';
import type { AgentNode } from '../types';

interface MinimalGlobalConfig {
  ecdsaPrivateKey?: string;
  eciesPrivateKey?: string;
}

// 🎛️ 「后台任务轮询」总开关的持久化键：全局任务中心页脚一键暂停/恢复全部周期轮询。
//    暂停态跨刷新保持——App 挂载时的常规 start() 会被拦截，仅手动恢复或面板开关闭合时重新拉起。
const DAEMON_PAUSED_KEY = 'kisama_task_daemon_paused';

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

  // 💡 上次节点同步发起时间：可见性补跑的欠账判据
  private lastNodeSyncAt = 0;
  // ☁️ 上次配置云同步发起时间：可见性补跑的欠账判据（云同步只 1 次 GET，
  //    补拉门槛远小于节点探测——后者一轮要对全部节点发起真实连接）
  private lastConfigSyncAt = 0;

  // 💡 启动错峰的三个初始 setTimeout 句柄（按职责拆分：面板「后台轮询」开关只停任务维护那个），
  //    stop() 时一并取消，避免启动后数秒内 stop 仍触发一轮完整任务
  private taskBootTimer: number | null = null;
  private syncBootTimer: number | null = null;
  private configBootTimer: number | null = null;

  private visibilityHandler: (() => void) | null = null;

  // 🎛️ 面板「后台任务轮询」开关：暂停时 start() 直接跳过，全部周期轮询保持关闭。
  //    内存态在 start() 入口与 localStorage 对账（覆盖冷启动/模块热重载两种场景）。
  private paused = false;

  private readonly TASK_INTERVAL_MS = 5 * 60 * 1000;
  private readonly SYNC_INTERVAL_MS = 10 * 60 * 1000;
  private readonly CONFIG_SYNC_INTERVAL_MS = 10 * 60 * 1000; // ☁️ 配置云同步周期
  private readonly CONFIG_SYNC_VISIBLE_CATCHUP_MS = 2 * 60 * 1000; // ☁️ 切回标签页的补拉欠账门槛
  private readonly BACKOFF_MAX_MS = 12 * 60 * 60 * 1000; // 最长退却12小时
  private readonly CLIENT_TTL_MS = 9 * 60 * 1000; // 会话缓存约覆盖两轮维护周期
  private readonly MAX_CONCURRENCY = 4; // 节点并发上限，避免打满浏览器并发连接

  public start() {
    // 🎛️ 面板「后台轮询」开关处于暂停：仅任务维护循环不启动；
    //    节点 baseinfo 在线探测同步与配置云同步与该开关无关，照常启动（面板在线状态与配置对齐不依赖它）
    this.paused = this.readPaused();
    if (this.paused) {
      console.log('🎛️ [TaskDaemon] 任务维护轮询已由面板开关暂停（节点探测/云同步照常启动）');
    }
    this.ensureTaskLoop();

    if (!this.syncTimer) {
      console.log('🔄 [TaskDaemon] 节点同步进程已启动，周期: 10分钟');
      this.syncBootTimer = window.setTimeout(() => {
        this.runNodeSync();
      }, 20000);

      this.syncTimer = window.setInterval(() => {
        this.runNodeSync();
      }, this.SYNC_INTERVAL_MS);
    }

    if (!this.configSyncTimer) {
      console.log('☁️ [TaskDaemon] 配置云同步进程已启动，周期: 10分钟');
      this.configBootTimer = window.setTimeout(() => {
        this.runConfigSyncJob();
      }, 5000); // ☁️ 启动即拉：打开面板数秒内先对齐云端一次（仅 1 次 GET，
      // 与节点探测的初始化无资源冲突；心跳已不污染内容指纹，早跑无副作用）

      this.configSyncTimer = window.setInterval(() => {
        this.runConfigSyncJob();
      }, this.CONFIG_SYNC_INTERVAL_MS);
    }

    // 💡 页面可见性门禁：后台标签页期间周期 tick 全部跳过（省请求）；
    //    回到前台仅在「欠账」时补跑一次。节点探测欠账门槛 = 一个完整周期
    //    （一轮探测要对全部节点发起真实连接，必须克制）；配置云同步欠账门槛
    //    仅 2 分钟（补拉只花 1 次 GET，几 KB，分叉窗口越小越好）
    if (typeof document !== 'undefined' && !this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState !== 'visible') return;
        if (Date.now() - this.lastNodeSyncAt >= this.SYNC_INTERVAL_MS) {
          this.runNodeSync();
        }
        if (Date.now() - this.lastConfigSyncAt >= this.CONFIG_SYNC_VISIBLE_CATCHUP_MS) {
          this.runConfigSyncJob();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  /** 任务维护循环（受面板「后台轮询」开关管辖，这是唯一被开关控制的循环）：已启动则幂等跳过 */
  private ensureTaskLoop() {
    if (this.paused || this.taskTimer) return;
    console.log('🛡️ [TaskDaemon] 任务守护进程已启动，周期: 5分钟');
    this.taskBootTimer = window.setTimeout(() => {
      this.runTaskMaintenance();
    }, 10000);

    this.taskTimer = window.setInterval(() => {
      this.runTaskMaintenance();
    }, this.TASK_INTERVAL_MS);
  }

  /** 仅停止任务维护循环——节点探测同步与云配置同步两条循环不受面板开关影响 */
  private stopTaskLoop() {
    if (this.taskBootTimer) { clearTimeout(this.taskBootTimer); this.taskBootTimer = null; }
    if (this.taskTimer) { clearInterval(this.taskTimer); this.taskTimer = null; }
  }

  public stop() {
    this.stopTaskLoop();
    if (this.syncBootTimer) { clearTimeout(this.syncBootTimer); this.syncBootTimer = null; }
    if (this.configBootTimer) { clearTimeout(this.configBootTimer); this.configBootTimer = null; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.configSyncTimer) { clearInterval(this.configSyncTimer); this.configSyncTimer = null; }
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
   *  - 恢复 → start() 幂等拉起全部循环（任务维护走启动错峰 10s 后首跑 + 周期节拍）；
   *    可见性欠账补跑只覆盖节点同步/云配置同步，任务维护本就不在补跑清单里。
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

  /** 页面处于后台标签页时跳过本轮，避免白白打满所有节点 */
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
   */
  private async runConfigSyncJob() {
    if (this.configSyncRunning || this.isPageHidden()) return;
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
  private async runNodeSync() {
    if (this.nodeSyncRunning || this.isPageHidden()) return;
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

      console.log(`[TaskDaemon] 开始节点同步检查 (共${nodeList.length}个节点)...`);

      await mapWithConcurrency(nodeList, this.MAX_CONCURRENCY, async (node) => {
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
        (skipCount > 0 ? ` (跳过${skipCount}个退却中节点)` : '')
      );
    } finally {
      this.nodeSyncRunning = false;
    }
  }

  // ==================== 任务 2：维护节点脚本任务 (5分钟) ====================
  private async runTaskMaintenance() {
    if (this.taskMaintenanceRunning || this.isPageHidden()) return;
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
   * 维护单个节点：拉取一次性/定时任务并按需恢复（远端为空而本地有时回灌）。
   * 会话客户端走 TTL 缓存；失败视为会话可能过期，丢弃缓存重新握手后立刻重试一轮。
   * ⚠️ 任务数据流向是单向的（面板 → 节点）：本维护只做「同步核对 + 丢失恢复」，
   * 不把节点侧清单回写面板镜像——面板展示以本地 localStorage 为准。
   */
  private async maintainNode(node: AgentNode, globalConfig?: MinimalGlobalConfig): Promise<void> {
    const fetchAndCheck = async (client: AgentClient) => {
      const [otRes, ctRes] = await Promise.all([
        client.getOneTimeTasks().catch(() => null),
        client.getCronTasks().catch(() => null)
      ]);
      if (otRes) await this.checkOnetimeTasks(client, node, otRes.tasks || []);
      if (ctRes) await this.checkCronTasks(client, node, ctRes.tasks || {});
    };

    try {
      const client = await this.getClient(node, globalConfig);
      await fetchAndCheck(client);
    } catch (err: any) {
      console.warn(`[TaskDaemon] 节点 [${node.name}] 本轮维护失败 (${err?.message || err})，丢弃会话缓存重试...`);
      this.clientCache.delete(node.id);
      try {
        const freshClient = await this.getClient(node, globalConfig);
        await fetchAndCheck(freshClient);
      } catch (retryErr: any) {
        this.clientCache.delete(node.id);
        console.error(`[TaskDaemon] 节点 [${node.name}] 维护请求失败:`, retryErr?.message || retryErr);
      }
    }
  }

  private async checkOnetimeTasks(client: AgentClient, node: AgentNode, remoteTasks: string[]) {
    const localTasks = node.onetimeTasks || [];
    if (remoteTasks.length === 0 && localTasks.length > 0) {
      console.log(`⚠️ [TaskDaemon] 节点 [${node.name}] 远程启动任务丢失，正在恢复...`);
      try {
        await client.setOneTimeTasks(localTasks);
        console.log(`✅ [TaskDaemon] 节点 [${node.name}] 启动任务恢复成功！`);
      } catch (e: any) {
        console.error(`❌ [TaskDaemon] 节点 [${node.name}] 启动任务恢复失败:`, e.message);
      }
    }
  }

  private async checkCronTasks(client: AgentClient, node: AgentNode, remoteTasks: Record<string, string>) {
    const localTasks = node.cronTasks || {};
    const remoteCount = Object.keys(remoteTasks).length;
    const localCount = Object.keys(localTasks).length;

    if (remoteCount === 0 && localCount > 0) {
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
