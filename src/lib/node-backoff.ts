// src/lib/node-backoff.ts
/**
 * 节点同步失败退避状态（内存态，刷新页面自动归零）。
 *
 * 独立成共享模块的原因：退避的记账在 task-daemon（daemon 轮失败累加/成功清除），
 * 但手动同步成功也必须清退避——否则节点侧恢复后（如 shz 发布页重新上报新隧道），
 * daemon 仍按退避跳过该节点，最长 12 小时不会自动重试。useNodes 不能反向
 * import task-daemon（会形成循环引用），故与 proxy-health.ts 同款「共享状态
 * 小模块」方案，两侧各取所需。
 */

export interface NodeBackoffEntry {
  failures: number;
  nextRetryAt: number;
}

const nodeBackoffs = new Map<string, NodeBackoffEntry>();

/** 取节点退避记录（无则 undefined）；daemon 轮据此跳过未到重试时间的节点 */
export function getNodeBackoff(id: string): NodeBackoffEntry | undefined {
  return nodeBackoffs.get(id);
}

/** 记账/累加失败：failures 与下次重试时间由调用方按指数退避策略计算 */
export function setNodeBackoff(id: string, failures: number, nextRetryAt: number): void {
  nodeBackoffs.set(id, { failures, nextRetryAt });
}

/** 清除节点退避记录：任一入口同步成功后调用，daemon 下一轮恢复对该节点的自动调度 */
export function clearNodeBackoff(id: string): void {
  nodeBackoffs.delete(id);
}
