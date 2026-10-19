// src/lib/task-tasks.ts
// 📋 任务清单的纯函数操作（按「条」处理，一条 = 一段完整脚本，可多行）。
//
// 为什么需要这层：
//   早期 TaskManager 用「一行一个命令」的语义（编辑框里整段 split('\n')），
//   而全局任务中心创建的任务允许**多行脚本**——用前者去编辑后者，一条多行任务会被
//   拆成多条，属于静默的数据损坏。这里把「按条增删改」的规则集中成纯函数，
//   两个面板共用同一套语义，也便于单测锁住边界。

/** 在末尾追加一条任务（空内容返回原数组的副本，避免调用方误判为“已添加”） */
export function addOnetimeTask(tasks: string[], cmd: string): string[] {
  const text = String(cmd ?? '').trim()
  if (!text) return [...tasks]
  return [...tasks, text]
}

/** 替换指定下标的任务；下标越界或内容为空时原样返回副本 */
export function updateOnetimeTask(tasks: string[], index: number, cmd: string): string[] {
  const text = String(cmd ?? '').trim()
  if (!text || index < 0 || index >= tasks.length) return [...tasks]
  const next = [...tasks]
  next[index] = text
  return next
}

/** 删除指定下标的任务；下标越界时原样返回副本 */
export function removeOnetimeTask(tasks: string[], index: number): string[] {
  if (index < 0 || index >= tasks.length) return [...tasks]
  return tasks.filter((_, i) => i !== index)
}

/** 新增/更新一条定时任务（expr → script），返回新对象，保持其它条目不变。
 *  extraKeys（可选）：停用仓库的 expr 清单——新增的 expr 与仓库撞键时拒绝（原样返回副本），
 *  维持「启用表 + 停用仓库 合计 expr 唯一」；更新已存在的键不受此约束。 */
export function upsertCronTask(record: Record<string, string>, expr: string, cmd: string, extraKeys?: Record<string, string>): Record<string, string> {
  const key = String(expr ?? '').trim()
  const text = String(cmd ?? '').trim()
  if (!key || !text) return { ...record }
  if (record[key] === undefined && extraKeys && extraKeys[key] !== undefined) return { ...record }
  return { ...record, [key]: text }
}

/** 删除指定表达式的定时任务 */
export function removeCronTask(record: Record<string, string>, expr: string): Record<string, string> {
  if (record[expr] === undefined) return { ...record }
  const next = { ...record }
  delete next[expr]
  return next
}

// ==================== 🚪 启用表 ↔ 停用仓库（vault）双区原位移动 ====================
// 语义约定（停用仓库的权威说明）：
//  - 「启用表」= onetimeTasks / cronTasks 两张表，与节点保持一致（推送的永远是它们）；
//  - 「停用仓库」= disabledOnetimeTasks / disabledCronTasks，只存在面板镜像，节点永不感知；
//  - 停用 = 启用表 → 仓库（追加到仓库尾部）；启用 = 仓库 → 启用表（追加到启用表末尾，不还原原下标）；
//  - 返回 [启用表, 仓库] 双值；边界沿用本文件惯例：越界/表达式冲突时原样返回副本。

/** 停用一条启动任务：从启用表移除，追加进停用仓库尾部 */
export function disableOnetimeTask(tasks: string[], vault: string[], index: number): [string[], string[]] {
  if (index < 0 || index >= tasks.length) return [[...tasks], [...vault]]
  const next = tasks.filter((_, i) => i !== index)
  return [next, [...vault, tasks[index]]]
}

/** 启用一条停用的启动任务：从仓库移除，追加到启用表末尾 */
export function enableOnetimeTask(tasks: string[], vault: string[], vaultIndex: number): [string[], string[]] {
  if (vaultIndex < 0 || vaultIndex >= vault.length) return [[...tasks], [...vault]]
  return [[...tasks, vault[vaultIndex]], vault.filter((_, i) => i !== vaultIndex)]
}

/** 停用一条定时任务：expr 连同脚本移入仓库。缺失/撞键时原样返回副本 */
export function disableCronTask(record: Record<string, string>, vault: Record<string, string>, expr: string): [Record<string, string>, Record<string, string>] {
  if (record[expr] === undefined || vault[expr] !== undefined) return [{ ...record }, { ...vault }]
  const { [expr]: script, ...rest } = record
  return [rest, { ...vault, [expr]: script }]
}

/** 启用一条停用的定时任务：expr 连同脚本移回启用表。缺失/启用区已有同键时原样返回副本 */
export function enableCronTask(record: Record<string, string>, vault: Record<string, string>, expr: string): [Record<string, string>, Record<string, string>] {
  if (vault[expr] === undefined || record[expr] !== undefined) return [{ ...record }, { ...vault }]
  const { [expr]: script, ...rest } = vault
  return [{ ...record, [expr]: script }, rest]
}

/**
 * 多行脚本「按条」语义的自检：拆行数与被编辑条数无关。
 * 用于回归测试：确认一条含 N 行的脚本仍然只算 1 条任务。
 */
export function countTasks(tasks: unknown[]): number {
  return Array.isArray(tasks) ? tasks.length : 0
}
