// src/lib/node-tombstone.ts
/**
 * 🪦 节点删除墓碑：回收站冻结条目（deletedAt）在云同步链路充当删除标记，
 * 参与「删除 vs 节点修改」的裁决。
 *
 * 【裁决规则（混合制）】
 *   维持删除 ⇔ 节点配置内容与冻结副本一致 且 节点时间戳不晚于删除时间；
 *   其余情况 → 节点存活（他机真实编辑了配置 / 手动恢复刷新了时间戳），墓碑随之清理。
 *
 * 为什么必须做内容比对：updatedAt 曾被探测心跳反复刷新（且跨设备时钟不可信），
 * 若只比时间戳，A 端的删除会被 B 端心跳刷出来的"更新时间戳"反超——B 端把节点
 * 复活并回推云端，删除彻底逆转（同一份配置两端两种展示的根源）。
 * 内容指纹剔除全部易变字段（status/baseinfo/lastConnected/ipType/flag 本就不在
 * nodeStableSignature 内，此处再剔除 updatedAt），探测心跳对内容指纹零影响。
 * 时间戳条件则给「手动恢复」留活路：恢复会刷新 updatedAt，晚于删除时间即存活，
 * 不会被云端残留的旧墓碑再次删掉。
 *
 * 纯函数、无 Vue/localStorage 依赖，可单独打包自测。
 */

import { nodeStableSignature } from './node-stable';

export interface TombstoneEntry {
  id?: string;
  deletedAt?: number;
}

export interface Tombstone {
  /** 冻结（删除）时间戳 */
  deletedAt: number;
  /** 冻结时的配置内容指纹（不含 updatedAt） */
  configSig: string;
}

/** 配置内容指纹：nodeStableSignature 再剔除 updatedAt 后稳定序列化 */
const configSigOf = (n: unknown): string => {
  const { updatedAt: _updatedAt, ...sig } = nodeStableSignature((n ?? {}) as any);
  return JSON.stringify(sig);
};

/** 从回收站条目集合提取 id → 墓碑（同 id 取 deletedAt 较大者；无 id/deletedAt 的脏条目跳过） */
export function buildTombstoneIndex(bin: TombstoneEntry[] | null | undefined): Map<string, Tombstone> {
  const index = new Map<string, Tombstone>();
  if (!Array.isArray(bin)) return index;
  for (const entry of bin) {
    if (!entry?.id || typeof entry.deletedAt !== 'number') continue;
    const prev = index.get(entry.id);
    if (!prev || entry.deletedAt > prev.deletedAt) {
      index.set(entry.id, { deletedAt: entry.deletedAt, configSig: configSigOf(entry) });
    }
  }
  return index;
}

/** 节点时间戳口径，与 configsync 的 LWW 一致：updatedAt 缺省回退 createdAt，再缺省 0 */
export const nodeStampOf = (n: { updatedAt?: number; createdAt?: number } | null | undefined): number =>
  n?.updatedAt ?? n?.createdAt ?? 0;

/**
 * 若墓碑应当否决该节点（维持删除），返回墓碑的 deletedAt；否则返回 undefined（节点存活）。
 */
export function tombstoneDeletionFor(
  node: { id?: string; updatedAt?: number; createdAt?: number } | null | undefined,
  index: Map<string, Tombstone>,
): number | undefined {
  if (!node?.id) return undefined;
  const tombstone = index.get(node.id);
  if (!tombstone) return undefined;
  // 内容一致才谈得上"删除仍然有效"：探测缓存怎么变都不影响这一判定
  if (configSigOf(node) !== tombstone.configSig) return undefined;
  return nodeStampOf(node) <= tombstone.deletedAt ? tombstone.deletedAt : undefined;
}
