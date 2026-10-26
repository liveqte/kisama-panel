// src/lib/config-sync-scheduler.ts
/**
 * ☁️ 配置云同步触发调度器（变更即触发）
 *
 * 背景：云同步原有两个触发点——登录后首同步 + daemon 每 10 分钟轮询，
 * 一台机器的变更最坏 ~20 分钟才到另一台，期间双机各持一份可能分化的配置。
 * 本调度器让"用户配置意图"的变更在数秒内上云：变更点调用 scheduleConfigSync()，
 * 尾沿防抖把连续变更簇（批量导入、AI 批量修改）合并为一轮 runConfigSync
 * （幂等，内容一致时走 in-sync 快速通道零写入）。
 *
 * 【为什么是独立叶子模块】触发方（useNodes / 各组件 / AI executor）与执行方
 * （configsync）之间本就互相 import，调度器若依赖任一方都会成环。
 * 因此调度器零依赖：configsync 在模块初始化时把执行器注册进来（registerConfigSyncExecutor）。
 *
 * 【只挂"用户配置意图"】探测心跳（updateNodeRuntime）、探活缓存回写
 * （proxy-health 的 healthyDomains）、AI 会话/教训等运行时数据一律不触发——
 * 它们要么不影响内容指纹，要么不该漫游。
 */

export type SchedulerSyncOutcome =
  | 'no-login' | 'busy' | 'in-sync' | 'pushed' | 'pulled' | 'merged' | 'error';

type SyncExecutor = () => Promise<SchedulerSyncOutcome>;

// ⏱️ 默认时序；测试可通过 __setSchedulerTiming 覆盖
let debounceMs = 4_000;      // 尾沿防抖窗口
let retryDelayMs = 20_000;   // busy/error 后的有界重试间隔

let executor: SyncExecutor | null = null;
// ⚙️ 自动同步总闸（可选）：返回 true=允许自动触发。持有方（task-daemon）把云同步轮询
//    开关注册于此后，变更驱动 fire 与隐藏前冲刷一并受管——关闭期间变更不上云（重新开启
//    由调用方的启动即拉补齐对齐）；登录首同步等显式动作直接调执行器，不经本闸
let autoSyncGate: (() => boolean) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let suppressed = false;

/** configsync 模块初始化时注册执行器 */
export function registerConfigSyncExecutor(fn: SyncExecutor): void {
  executor = fn;
}

/** ⚙️ 注册"自动同步允许"闸（task-daemon 在单例初始化时传入；传 null 撤闸） */
export function registerConfigSyncAutoGate(fn: (() => boolean) | null): void {
  autoSyncGate = fn;
}

/**
 * 抑制窗口：窗口内的 scheduleConfigSync() 直接忽略。
 * 云同步把远端包应用到本地（applyFullBackupBundle → importConfig 等）会
 * 走到与用户变更相同的写入函数，不抑制就会"同步触发同步"空转。
 */
export function runSuppressed<T>(fn: () => T): T {
  const prev = suppressed;
  suppressed = true;
  try {
    return fn();
  } finally {
    suppressed = prev;
  }
}

/** 变更点调用：安排一轮防抖云同步。未登录时执行器首步即返回 no-login，零网络开销 */
export function scheduleConfigSync(reason = 'config-changed'): void {
  if (!executor || suppressed) return;
  // 新变更到来时作废挂起的重试（防抖后的新一轮已覆盖其目的）
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void fire(reason, false);
  }, debounceMs);
}

const fire = async (reason: string, isRetry: boolean): Promise<void> => {
  if (!executor) return;
  // ⚙️ 云同步自动同步总闸：关闭期间变更静默不上云（不重试；对齐交给重新开启时的启动即拉）
  if (autoSyncGate && !autoSyncGate()) return;
  const outcome = await executor();
  // busy：另一轮同步正在进行（大概率已覆盖本次变更）；error：网络等失败。
  // 两者都只做一次有界重试，仍不成功则交给 daemon 周期轮询兜底，绝不无限循环
  if ((outcome === 'busy' || outcome === 'error') && !isRetry) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void fire(reason, true);
    }, retryDelayMs);
  }
};

/** 关键时刻冲刷挂起的触发：页面隐藏前变更也不丢上云时机（对齐 flushPersist 范式）。
 *  ⚙️ 自动同步总闸关闭时不冲刷（同时丢弃挂起防抖）——抖动也不该越过用户的关闭决定 */
export function flushPendingConfigSync(): void {
  if (!executor) return;
  if (autoSyncGate && !autoSyncGate()) {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    return;
  }
  if (!debounceTimer) return;
  clearTimeout(debounceTimer);
  debounceTimer = null;
  void fire('flush', false);
}

// 页面隐藏前冲刷。监听器注册于 useNodes 的 flushPersist 之前——隐藏事件的
// 回调按注册顺序执行，但云同步的节点数据取自内存 ref 而非 localStorage，
// 与落盘防抖无先后依赖，此处顺序不影响正确性
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingConfigSync();
  });
}

/** ⚙️ 仅测试用：覆盖防抖/重试时序 */
export function __setSchedulerTiming(timing: { debounceMs?: number; retryDelayMs?: number }): void {
  if (timing.debounceMs !== undefined) debounceMs = timing.debounceMs;
  if (timing.retryDelayMs !== undefined) retryDelayMs = timing.retryDelayMs;
}
