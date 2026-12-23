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

// ==================== 🪪 任务元数据行（agent 0.6.2 契约） ====================
// 任务身份 = agent 端盖章的一行保留注释，随脚本逐字往返（POST → 存储 → GET → KSTORE 持久化）：
//   `kisama-task: id=<创建时刻ms> updated=<最后修改时刻ms>`
// 平台注释语法由 agent 落库时按自己平台写（Unix `# ` / Windows `rem `），执行零副作用；
// 面板只负责解析两种语法 + 编辑保存时以 `#` 语法重盖章（agent 收到后会按平台规范化），
// 新增任务不写行（agent 首推时赋 id）。合并的身份与新旧裁决规则见 mergeNodeTasks。

/** 合并机制的门禁版本：agent ≥0.6.2 才参与 ID 感知双向合并（更老版本维持「全空回灌」旧契约） */
export const TASK_MERGE_AGENT_VERSION = '0.6.2'

export interface TaskMeta {
  /** 创建时刻毫秒时间戳（agent 赋号，任务一生的稳定身份） */
  id: string
  /** 最后修改时刻毫秒时间戳（0 = 行里缺 updated 字段） */
  updated: number
}

// 行首允许 # 或 rem（Windows cmd 注释），标记后允许任意键值对，这里只消费 id/updated
const TASK_META_LINE_RE = /^\s*(?:#|rem\b)\s*kisama-task:\s*(.*)$/i

/** 从脚本前 3 行解析元数据行（契约位置：首行，或 `#!` shebang 后一行）；没有返回 null */
export function readTaskMeta(script: string): TaskMeta | null {
  const lines = String(script ?? '').split('\n').slice(0, 3)
  for (const line of lines) {
    const m = TASK_META_LINE_RE.exec(line)
    if (!m) continue
    const id = /\bid=(\d+)\b/.exec(m[1])?.[1]
    if (!id) return null
    const updated = Number(/\bupdated=(\d+)\b/.exec(m[1])?.[1] || 0)
    return { id, updated }
  }
  return null
}

/** 剥掉元数据行后的「有效脚本」（比对/展示/编辑统一用它；无行时原样返回） */
export function stripTaskMetaLine(script: string): string {
  const raw = String(script ?? '')
  const lines = raw.split('\n')
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    if (TASK_META_LINE_RE.test(lines[i])) {
      return [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n')
    }
  }
  return raw
}

/** 把元数据行插到脚本头部（首行是 shebang 则第二行）；已有行先剥再插，面板统一写 `#` 语法 */
export function withTaskMeta(script: string, meta: TaskMeta): string {
  const effective = stripTaskMetaLine(script)
  const line = `# kisama-task: id=${meta.id} updated=${meta.updated}`
  const lines = effective.split('\n')
  if (lines[0]?.startsWith('#!')) lines.splice(1, 0, line)
  else lines.unshift(line)
  return lines.join('\n')
}

/**
 * 编辑保存的重新盖章：保留原条目的任务 id（身份不因编辑而变），updated 刷成编辑时刻；
 * 原条目没有元数据行（老任务尚未被 agent 赋号）则原样返回新内容，交由 agent 首推时赋号。
 */
export function restampEditedTask(original: string, edited: string, now: number = Date.now()): string {
  const meta = readTaskMeta(original)
  if (!meta) return edited
  return withTaskMeta(edited, { id: meta.id, updated: now })
}

// ==================== 🔀 双向合并（agent ≥0.6.2，fetch → 差异裁决 → 两端同步） ====================
// 身份判定（对每一条任务）：
//   1. 两侧都有元数据行 → id 相同 = 同一任务（cron 允许跨表达式：改调度时间的任务仍是同一条）；
//   2. 任一侧无行 → 比对「有效脚本」（剥行后 trim）：全等 = 同一任务（内容相同取带行的一侧，
//      把身份回填给没行的一侧）；不全等 = 不同任务；
// 同一任务两端内容/表达式分歧 → updated 新者胜（修改时间戳裁决），平局面板胜；
// 不同任务 → 并集（onetime 保持本地顺序、远端采纳条目追加在后；cron 键集取并）；
// cron 同表达式撞上不同任务（面板 UI 造不出来，属节点侧手工/异常数据）→ 兜底 updated 新者胜、平局面板胜；
// 停用仓库拦截：远端条目 id 命中仓库、onetime 脚本全等（含剥行后全等）、cron 表达式命中仓库 → 不采纳，
//   并随合并结果从节点剔除（防复活收编进合并）。
// 写入判定只看剥行后的有效内容：元数据行差异（如 agent 重盖的 updated）不触发任何请求，
// 但采纳远端条目时连同其新行一起回写镜像，让镜像行保持节点侧真相。

interface ParsedTask {
  raw: string
  meta: TaskMeta | null
  /** 剥元数据行并 trim 后的有效脚本（身份与变化判定统一口径） */
  effective: string
}

function parseTask(raw: string): ParsedTask {
  return { raw: String(raw ?? ''), meta: readTaskMeta(raw), effective: stripTaskMetaLine(raw).trim() }
}

/** 平局/内容全等时的取侧规则：谁带元数据行取谁（身份回填），都带或都不带取本地 */
function preferMetaSide<T extends ParsedTask>(local: T, remote: T): T {
  return remote.meta && !local.meta ? remote : local
}

export interface OnetimeMergeResult {
  onetime: string[]
  /** 合并结果 vs 本地镜像（内容级）：需要 updateNode 回写镜像 */
  mirrorChanged: boolean
  /** 合并结果 vs 远端（内容级）：需要 POST 下发节点 */
  nodeChanged: boolean
  /** 远端独有条目采纳数 */
  adopted: number
  /** 本地独有条目下发数 */
  pushed: number
  /** 同任务内容分歧按 updated 裁决的次数 */
  conflicts: number
  /** 停用仓库拦截的远端条目数 */
  suppressed: number
}

export function mergeOnetimeTables(
  local: string[],
  remote: string[],
  vault: string[] | undefined
): OnetimeMergeResult {
  const vaultIds = new Set<string>()
  const vaultRaw = new Set<string>()
  const vaultEff = new Set<string>()
  for (const v of vault || []) {
    const m = readTaskMeta(v)
    if (m) vaultIds.add(m.id)
    vaultRaw.add(v)
    vaultEff.add(stripTaskMetaLine(v).trim())
  }

  const remoteParsed = (remote || []).map(parseTask)
  const usedRemote = new Set<number>()
  const out: string[] = []
  let adopted = 0
  let pushed = 0
  let conflicts = 0
  let suppressed = 0

  for (const lp of (local || []).map(parseTask)) {
    // 同任务匹配：id 优先；任一侧无行时按有效脚本全等兜底（两侧都有不同 id = 两条任务，不匹配）
    let match = -1
    if (lp.meta) {
      match = remoteParsed.findIndex((rp, i) => !usedRemote.has(i) && rp.meta?.id === lp.meta!.id)
    }
    if (match === -1) {
      match = remoteParsed.findIndex(
        (rp, i) => !usedRemote.has(i) && rp.effective === lp.effective && (!lp.meta || !rp.meta)
      )
    }
    if (match === -1) {
      out.push(lp.raw)
      pushed++
      continue
    }
    const rp = remoteParsed[match]
    usedRemote.add(match)
    if (lp.effective !== rp.effective) conflicts++
    const winner =
      (rp.meta?.updated ?? 0) > (lp.meta?.updated ?? 0)
        ? rp
        : preferMetaSide(lp, rp)
    out.push(winner.raw)
  }

  for (const [i, rp] of remoteParsed.entries()) {
    if (usedRemote.has(i)) continue
    if (
      (rp.meta && vaultIds.has(rp.meta.id)) ||
      vaultRaw.has(rp.raw) ||
      vaultEff.has(rp.effective)
    ) {
      suppressed++
      continue
    }
    out.push(rp.raw)
    adopted++
  }

  const effList = (arr: string[]) => arr.map(s => stripTaskMetaLine(s).trim())
  const sameList = (a: string[], b: string[]) =>
    a.length === b.length && a.every((s, i) => s === b[i])
  const outEff = effList(out)
  return {
    onetime: out,
    mirrorChanged: !sameList(outEff, effList(local || [])),
    nodeChanged: !sameList(outEff, effList(remote || [])),
    adopted,
    pushed,
    conflicts,
    suppressed,
  }
}

export interface CronMergeResult {
  cron: Record<string, string>
  mirrorChanged: boolean
  nodeChanged: boolean
  adopted: number
  pushed: number
  conflicts: number
  suppressed: number
}

export function mergeCronTables(
  local: Record<string, string>,
  remote: Record<string, string>,
  vault: Record<string, string> | undefined
): CronMergeResult {
  const vaultIds = new Set<string>()
  const vaultExprs = new Set<string>()
  for (const [e, s] of Object.entries(vault || {})) {
    const m = readTaskMeta(s)
    if (m) vaultIds.add(m.id)
    vaultExprs.add(e)
  }

  const localEntries = Object.entries(local || {}).map(([expr, raw]) => ({ expr, ...parseTask(raw) }))
  const remoteEntries = Object.entries(remote || {}).map(([expr, raw]) => ({ expr, ...parseTask(raw) }))
  const usedRemote = new Set<number>()
  const out: Record<string, string> = {}
  let adopted = 0
  let pushed = 0
  let conflicts = 0
  let suppressed = 0

  for (const lp of localEntries) {
    // ① id 跨表达式匹配：同一条任务改了调度时间也能认出来
    let match = -1
    if (lp.meta) {
      match = remoteEntries.findIndex((rp, i) => !usedRemote.has(i) && rp.meta?.id === lp.meta!.id)
    }
    // ② 同表达式 + 有效脚本全等（任一侧无行）——内容匹配保老 id
    if (match === -1) {
      match = remoteEntries.findIndex(
        (rp, i) =>
          !usedRemote.has(i) &&
          rp.expr === lp.expr &&
          rp.effective === lp.effective &&
          (!lp.meta || !rp.meta)
      )
    }
    if (match >= 0) {
      const rp = remoteEntries[match]
      usedRemote.add(match)
      if (lp.effective !== rp.effective || lp.expr !== rp.expr) conflicts++
      const winner =
        (rp.meta?.updated ?? 0) > (lp.meta?.updated ?? 0)
          ? rp
          : lp.effective === rp.effective && lp.expr === rp.expr
            ? preferMetaSide(lp, rp)
            : lp
      out[winner.expr] = winner.raw
      continue
    }
    // ③ 本地独有，但同表达式撞上未匹配的远端不同任务 → 撞槽兜底：updated 新者胜，平局面板胜
    const rival = remoteEntries.findIndex((rp, i) => !usedRemote.has(i) && rp.expr === lp.expr)
    if (rival >= 0) {
      const rp = remoteEntries[rival]
      usedRemote.add(rival)
      conflicts++
      const winner = (rp.meta?.updated ?? 0) > (lp.meta?.updated ?? 0) ? rp : lp
      out[winner.expr] = winner.raw
      continue
    }
    out[lp.expr] = lp.raw
    pushed++
  }

  // ④ 远端独有条目：命中停用仓库（表达式或 id）→ 拦截；否则采纳回镜像
  for (const [i, rp] of remoteEntries.entries()) {
    if (usedRemote.has(i)) continue
    if (vaultExprs.has(rp.expr) || (rp.meta && vaultIds.has(rp.meta.id))) {
      suppressed++
      continue
    }
    out[rp.expr] = rp.raw
    adopted++
  }

  // cron 比较顺序无关：键集 + 逐键有效脚本全等（Go 版 agent 的 JSON 序列化按键排序，
  // 直接 stringify 比对会因键序永久误判差异、导致守护循环每轮重推）
  const effRecord = (r: Record<string, string>) => {
    const o: Record<string, string> = {}
    for (const [k, v] of Object.entries(r)) o[k] = stripTaskMetaLine(v).trim()
    return o
  }
  const sameRecord = (a: Record<string, string>, b: Record<string, string>) => {
    const ka = Object.keys(a)
    if (ka.length !== Object.keys(b).length) return false
    return ka.every(k => b[k] !== undefined && b[k] === a[k])
  }
  const outEff = effRecord(out)
  return {
    cron: out,
    mirrorChanged: !sameRecord(outEff, effRecord(local || {})),
    nodeChanged: !sameRecord(outEff, effRecord(remote || {})),
    adopted,
    pushed,
    conflicts,
    suppressed,
  }
}

export interface TaskMergeResult {
  onetime: string[]
  cron: Record<string, string>
  mirrorOnetimeChanged: boolean
  nodeOnetimeChanged: boolean
  mirrorCronChanged: boolean
  nodeCronChanged: boolean
  adoptedOnetime: number
  pushedOnetime: number
  adoptedCron: number
  pushedCron: number
  /** 两表合计统计（toast/日志汇总用） */
  stats: { adopted: number; pushed: number; conflicts: number; suppressed: number }
}

/**
 * 节点任务双向合并总入口（onetime/cron 两表独立裁决）。
 * 返回合并后的两表（两端都应对齐到它）+ 两侧变化标记 + 统计；
 * 调用方按 nodeChanged 决定 POST、按 mirrorChanged 决定 updateNode（推给节点失败的表不要回写镜像）。
 */
export function mergeNodeTasks(input: {
  localOnetime: string[]
  localCron: Record<string, string>
  remoteOnetime: string[]
  remoteCron: Record<string, string>
  vaultOnetime?: string[]
  vaultCron?: Record<string, string>
}): TaskMergeResult {
  const ot = mergeOnetimeTables(input.localOnetime, input.remoteOnetime, input.vaultOnetime)
  const ct = mergeCronTables(input.localCron, input.remoteCron, input.vaultCron)
  return {
    onetime: ot.onetime,
    cron: ct.cron,
    mirrorOnetimeChanged: ot.mirrorChanged,
    nodeOnetimeChanged: ot.nodeChanged,
    adoptedOnetime: ot.adopted,
    pushedOnetime: ot.pushed,
    mirrorCronChanged: ct.mirrorChanged,
    nodeCronChanged: ct.nodeChanged,
    adoptedCron: ct.adopted,
    pushedCron: ct.pushed,
    stats: {
      adopted: ot.adopted + ct.adopted,
      pushed: ot.pushed + ct.pushed,
      conflicts: ot.conflicts + ct.conflicts,
      suppressed: ot.suppressed + ct.suppressed,
    },
  }
}

// ==================== 🚧 旧版 Java 启动任务生命周期闩锁 ====================
// Java / Java11 < 0.7.2 在生命周期首跑（启动恢复执行或首次非空 POST）后会拒绝对
// POST /api/task/onetime 的任何后续写入：
//   400 {"status":"error","message":"Onetime tasks have already been executed in this lifecycle."}
// （并发兜底文案为 "Onetime tasks can only be executed once per lifecycle."）
// 连接本身是通的（GET 等接口全部正常），只是任务表不会落到节点；本生命周期内重试永远不会成功，
// 0.7.2 起五端已统一移除该闩锁（docs/API.MD 7.1.5）。
// 调用方必须把它与「节点离线/网络失败」区分：保留本地镜像与待同步标记、提示升级代理即可，
// 不要套用离线文案，也不要因此丢弃会话缓存重连。
export const ONETIME_LIFECYCLE_LOCK_AGENT_VERSION = '0.7.2'

const ONETIME_LIFECYCLE_LOCK_RE =
  /onetime tasks (?:have )?already been executed|onetime tasks can only be executed once per lifecycle/i

/** 是否为旧版 Java 代理的 onetime 生命周期闩锁拒绝（HTTP 400 + 固定文案）——不是离线 */
export function isOnetimeLifecycleLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { statusCode?: unknown; message?: unknown; data?: unknown }
  if (typeof e.statusCode === 'number' && e.statusCode !== 400) return false
  const texts: unknown[] = [e.message]
  if (typeof e.data === 'string') texts.push(e.data)
  else if (e.data && typeof e.data === 'object') {
    const record = e.data as Record<string, unknown>
    texts.push(record.message, record.error)
  }
  return texts.some(text => typeof text === 'string' && ONETIME_LIFECYCLE_LOCK_RE.test(text))
}

/** 统一的闩锁提示文案（节点在线，仅旧版 Java 代理暂不接受任务表热更新） */
export function onetimeLifecycleLockNotice(prefix = ''): string {
  return `${prefix}节点在线，但 Java/Java11 代理 < 0.7.2 已在本生命周期执行过启动任务，任务表暂不支持热更新；修改已保留在本地，升级代理到 0.7.2+ 后自动下发`
}

// ==================== ⏰ Cron 常用预设 ====================
// 全局任务中心与单节点任务管理共用：列表框选中即替换/填入表达式，仍可手动微调（输入框始终可自由输入）
export const DEFAULT_CRON_EXPR = '0 8 * * *' // 每天 8:00

export const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '每天 8:00', expr: DEFAULT_CRON_EXPR },
  { label: '每小时整点', expr: '0 * * * *' },
  { label: '每周一 8:00', expr: '0 8 * * 1' },
  { label: '每月 1 号 8:00', expr: '0 8 1 * *' },
  { label: '每分钟', expr: '* * * * *' },
]

export const CRON_PRESET_CUSTOM = '__custom__'

/** 当前表达式对应的预设（无匹配则回落「自定义」），用于列表框的双向显示 */
export function cronPresetOf(expr: string): string {
  const hit = CRON_PRESETS.find(p => p.expr === expr.trim())
  return hit ? hit.expr : CRON_PRESET_CUSTOM
}

/** 选择预设时写入新表达式；选「自定义」保留用户当前手输的值 */
export function applyCronPreset(current: string, value: string): string {
  return value === CRON_PRESET_CUSTOM ? current : value
}
