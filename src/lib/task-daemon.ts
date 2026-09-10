// src/lib/task-daemon.ts
// 🗄️ 注意：本守护进程只遍历 useNodes().nodes（活跃节点）。
// 回收站（agent_recycle_bin）中冻结的节点不在该列表中，因此永远不会
// 触发这里的脚本任务维护、基础信息同步或任务恢复逻辑。
import { useNodes } from '../composables/useNodes';
import { probeProxyPoolHealth } from './proxy-health';
import { AgentClient, createClientForNode, effectiveNodeDomain } from './agent-client';
import { withRetry } from './retry';
import { runConfigSync } from './configsync';
import type { AgentNode } from '../types';

interface MinimalGlobalConfig {
  ecdsaPrivateKey?: string;
  eciesPrivateKey?: string;
}

class TaskDaemon {
  private taskTimer: number | null = null;
  private syncTimer: number | null = null;
  private configSyncTimer: number | null = null;

  // 💡 按节点 ID 的失败退却状态（内存态，刷新页面自动归零）
  private nodeBackoffs = new Map<string, { failures: number; nextRetryAt: number }>();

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

  private visibilityHandler: (() => void) | null = null;

  private readonly TASK_INTERVAL_MS = 5 * 60 * 1000;
  private readonly SYNC_INTERVAL_MS = 10 * 60 * 1000;
  private readonly CONFIG_SYNC_INTERVAL_MS = 10 * 60 * 1000; // ☁️ 配置云同步周期
  private readonly BACKOFF_MAX_MS = 12 * 60 * 60 * 1000; // 最长退却12小时
  private readonly CLIENT_TTL_MS = 9 * 60 * 1000; // 会话缓存约覆盖两轮维护周期
  private readonly MAX_CONCURRENCY = 4; // 节点并发上限，避免打满浏览器并发连接

  public start() {
    if (!this.taskTimer) {
      console.log('🛡️ [TaskDaemon] 任务守护进程已启动，周期: 5分钟');
      setTimeout(() => {
        this.runTaskMaintenance();
      }, 10000);

      this.taskTimer = window.setInterval(() => {
        this.runTaskMaintenance();
      }, this.TASK_INTERVAL_MS);
    }

    if (!this.syncTimer) {
      console.log('🔄 [TaskDaemon] 节点同步进程已启动，周期: 10分钟');
      setTimeout(() => {
        this.runNodeSync();
      }, 20000);

      this.syncTimer = window.setInterval(() => {
        this.runNodeSync();
      }, this.SYNC_INTERVAL_MS);
    }

    if (!this.configSyncTimer) {
      console.log('☁️ [TaskDaemon] 配置云同步进程已启动，周期: 10分钟');
      setTimeout(() => {
        this.runConfigSyncJob();
      }, 45000); // 错峰启动，避开前两个任务的初始化高峰

      this.configSyncTimer = window.setInterval(() => {
        this.runConfigSyncJob();
      }, this.CONFIG_SYNC_INTERVAL_MS);
    }

    // 💡 页面可见性门禁：后台标签页期间周期 tick 全部跳过（省请求）；
    //    回到前台仅在「欠账」时补跑一次——即距上次同步已超过一个完整周期
    //    （后台期间 tick 确实被跳过了）。普通的快速 alt-tab / 窗口遮挡切换零请求，
    //    杜绝「每次切回页面就全量同步」；任何场景下请求总量都严格 ≤ 固定轮询版本
    if (typeof document !== 'undefined' && !this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState !== 'visible') return;
        if (Date.now() - this.lastNodeSyncAt < this.SYNC_INTERVAL_MS) return;
        this.runNodeSync();
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  public stop() {
    if (this.taskTimer) { clearInterval(this.taskTimer); this.taskTimer = null; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.configSyncTimer) { clearInterval(this.configSyncTimer); this.configSyncTimer = null; }
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    this.clientCache.clear();
    console.log('🛑 [TaskDaemon] 所有后台守护进程已停止');
  }

  /** 页面处于后台标签页时跳过本轮，避免白白打满所有节点 */
  private isPageHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  /** 通用并发上限遍历：worker 池模式，保证同时在飞的请求数不超过 limit */
  private async mapWithConcurrency<T>(list: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    if (list.length === 0) return;
    let idx = 0;
    const workerCount = Math.max(1, Math.min(limit, list.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (idx < list.length) {
        const item = list[idx++];
        await fn(item);
      }
    });
    await Promise.all(workers);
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
    const client = createClientForNode(node, globalConfig, { timeout: 15000 });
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

      await this.mapWithConcurrency(nodeList, this.MAX_CONCURRENCY, async (node) => {
        // 检查退却：尚未到达下一次重试时间则跳过
        const backoff = this.nodeBackoffs.get(node.id);
        if (backoff && now < backoff.nextRetryAt) {
          skipCount++;
          return;
        }

        eligibleCount++;
        try {
          await withRetry(() => syncNodeBaseInfo(node.id), {
            retries: 1,
            onRetry: () => console.warn(`[TaskDaemon] 节点 [${node.name}] 首次同步失败，正在尝试立刻重试...`),
          });
          // 同步成功 → 清除退却记录
          this.nodeBackoffs.delete(node.id);
          successCount++;
        } catch {
          // 二次重试依旧失败 → 指数退却 (1min, 2min, 4min, 8min ... 封顶12h)
          const existing = this.nodeBackoffs.get(node.id);
          const failures = (existing?.failures || 0) + 1;
          const delay = Math.min(Math.pow(2, failures - 1) * 60 * 1000, this.BACKOFF_MAX_MS);
          this.nodeBackoffs.set(node.id, { failures, nextRetryAt: Date.now() + delay });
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

      await this.mapWithConcurrency(maintainableNodes, this.MAX_CONCURRENCY, (node) =>
        this.maintainNode(node, globalConfig.value)
      );
    } finally {
      this.taskMaintenanceRunning = false;
    }
  }

  /**
   * 维护单个节点：拉取一次性/定时任务并按需恢复。
   * 会话客户端走 TTL 缓存；失败视为会话可能过期，丢弃缓存重新握手后立刻重试一轮。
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
