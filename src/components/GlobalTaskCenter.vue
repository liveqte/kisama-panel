<script setup lang="ts">
// 🗂️ 全局任务中心：以任务为中心的面板级聚合管理（不绑定单节点，与单节点 TaskManager 并存互补）
//  - 启动任务(onetime)/定时任务(cron) 双 Tab 分开展示，跨节点平铺为任务列表，
//    节点归属以徽章挂在条目上（点击徽章可筛选该节点），不再按节点分节浪费空间
//  - 任务可在节点之间转移（指派）：从源节点清单移除 + 写入目标节点清单，双端落盘
//  - 编辑支持多行脚本：一条任务 = 一段完整脚本（API 任务命令为 shell 字符串，多行原样支持），
//    区别于单节点管理器「每行一个命令」的拆分语义
//  - 在线节点并发拉取远端任务清单，离线节点的任务渲染本地镜像（localStorage）并标「离线·缓存」
//  - 离线编辑复用 tasksPendingSync 待同步机制：本地收下，上线后自动推送
//    （旧版 Java <0.7.2 的启动任务生命周期闩锁同样落本地待同步，不改写成「离线」）
//  - 日志不做聚合：跳转到对应节点的单节点任务管理（日志由节点实时提供）
import { ref, computed, watch, nextTick } from 'vue'
import { createClientForNode, type AgentClient } from '../lib/agent-client'
import type { AgentNode } from '../types'
import { useNodes } from '../composables/useNodes'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import { isPhpNode } from '../lib/node-meta'
import { taskDaemon } from '../lib/task-daemon'
import {
  disableCronTask,
  disableOnetimeTask,
  enableCronTask,
  enableOnetimeTask,
  isOnetimeLifecycleLockError,
  mergeNodeTasks,
  onetimeLifecycleLockNotice,
  restampEditedTask,
  stripTaskMetaLine,
  TASK_MERGE_AGENT_VERSION
} from '../lib/task-tasks'
import { isVersionAtLeast } from '../lib/version'
import {
  TEMPLATES,
  addBlock,
  blocksOf,
  cloneUnits,
  createEmptyUnit,
  fieldKey,
  findBlock,
  findTemplate,
  initialFieldValues,
  removeBlock,
  selectBlock,
  unitPresetById,
  type FieldValue
} from '../lib/task-templates/registry'
import { renderTemplate } from '../lib/task-templates/render'
import type { BlockDecl, TemplateDecl, UnitSpec } from '../lib/task-templates/types'
import DialogModal from './DialogModal.vue'
import TemplateFieldForm from './TemplateFieldForm.vue'
import TaskScriptPreview from './TaskScriptPreview.vue'
import AutoGrowTextarea from './AutoGrowTextarea.vue'

const props = defineProps<{
  visible: boolean
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
}>()

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void
  (e: 'close'): void
  (e: 'tasks', nodeId: string): void
}>()

const { nodes, updateNode } = useNodes()
const { showToast } = useToast()
const { confirmDialog } = useConfirm()

// 🎛️ 后台任务轮询开关：暂停 TaskDaemon 的任务维护循环（唯一由本开关管辖的循环，跨刷新保持）；
//    手动刷新与任务操作不走守护进程，暂停期间照常可用。节点探测的开关与周期
//    在「设置 → 通用设置」，云同步的开关与周期在 WebDAV 登录弹窗，
//    任务维护周期在下方「周期」选择器（同为设备本地运行态）。
const daemonPolling = ref(!taskDaemon.isPaused())
// ⚙️ 任务维护周期（可调，分钟档位）：保存即应用 daemon（重排节拍，欠账时间戳保留）
const POLL_INTERVAL_OPTIONS = [1, 2, 3, 5, 10, 15, 30, 60]
const daemonIntervalMin = ref(taskDaemon.getPollPrefs().taskIntervalMin)
watch(daemonIntervalMin, (min) => {
  taskDaemon.applyPollPrefs({ taskIntervalMin: min })
  showToast(`已应用：任务维护改为每 ${min} 分钟一轮（下一节拍起生效）`, 'success')
})
// 页脚开关的悬停说明改为动态（跟随当前周期，说明另一处入口）
const daemonPollToggleTitle = computed(() =>
  `⚡ 后台任务轮询（只管任务维护）：每 ${daemonIntervalMin.value} 分钟例行核对在线节点的启动/定时任务，` +
  '远端丢失时自动恢复；页面切后台时自动跳过。关闭即暂停该轮询且跨刷新保持；' +
  '节点在线探测的开关与周期在「设置 → 通用设置」，云同步的在 WebDAV 登录弹窗；手动刷新与任务操作照常'
)
watch(daemonPolling, (on) => {
  taskDaemon.setPaused(!on)
  showToast(
    on ? '已恢复后台任务轮询' : '已暂停后台任务轮询（仅任务维护；探测在设置-通用设置、云同步在 WebDAV 登录弹窗）',
    on ? 'success' : 'info'
  )
})

const activeTab = ref<'onetime' | 'cron'>('onetime')
const globalLoading = ref(false)
const filterNodeId = ref<string>('all')

// -------------------- 每节点聚合状态 --------------------
interface NodeTaskState {
  nodeId: string
  name: string
  isPhp: boolean
  online: boolean
  loading: boolean
  loaded: boolean
  offline: boolean // 握手/拉取失败：仅本地镜像可渲染
  onetimeTasks: string[]
  cronTasks: Record<string, string>
  // 🚪 停用仓库镜像：只存在面板（节点永不感知），随 buildStates 从节点记录带走
  disabledOnetime: string[]
  disabledCron: Record<string, string>
  cronActive: boolean | null
  pending: boolean
}

const states = ref<Map<string, NodeTaskState>>(new Map())
const stateList = computed(() => [...states.value.values()])
// PHP 探针节点不支持任务接口（与 NodeCard 隐藏任务入口同判据），不参与聚合
const visibleStates = computed(() => stateList.value.filter(s => !s.isPhp))

function buildStates() {
  const map = new Map<string, NodeTaskState>()
  for (const n of nodes.value) {
    map.set(n.id, {
      nodeId: n.id,
      name: n.name,
      isPhp: isPhpNode(n),
      online: n.status === 'online',
      loading: false,
      loaded: false,
      offline: false,
      onetimeTasks: [...(n.onetimeTasks || [])],
      cronTasks: { ...(n.cronTasks || {}) },
      disabledOnetime: [...(n.disabledOnetimeTasks || [])],
      disabledCron: { ...(n.disabledCronTasks || {}) },
      cronActive: null,
      pending: !!n.tasksPendingSync,
    })
  }
  states.value = map
  // 节点列表变化后，筛选目标可能已不存在 → 回落到全部
  if (filterNodeId.value !== 'all' && !map.has(filterNodeId.value)) filterNodeId.value = 'all'
}

const totalOnetime = computed(() => stateList.value.reduce((a, s) => a + (s.isPhp ? 0 : s.onetimeTasks.length), 0))
const totalCron = computed(() => stateList.value.reduce((a, s) => a + (s.isPhp ? 0 : Object.keys(s.cronTasks).length), 0))
const totalDisabled = computed(() =>
  stateList.value.reduce((a, s) => a + (s.isPhp ? 0 : s.disabledOnetime.length + Object.keys(s.disabledCron).length), 0))

// -------------------- 任务为中心的平铺行 --------------------
interface OnetimeRow { nodeId: string; nodeName: string; offline: boolean; pending: boolean; idx: number; cmd: string }
interface CronRow { nodeId: string; nodeName: string; offline: boolean; pending: boolean; expr: string; cmd: string }
// 🚪 停用仓库行：vaultIdx 是仓库内下标（启用/彻底删除以此定位）
interface DisabledOnetimeRow { nodeId: string; nodeName: string; offline: boolean; vaultIdx: number; cmd: string }
interface DisabledCronRow { nodeId: string; nodeName: string; offline: boolean; expr: string; cmd: string }

const onetimeRows = computed<OnetimeRow[]>(() => {
  const rows: OnetimeRow[] = []
  for (const s of visibleStates.value) {
    if (filterNodeId.value !== 'all' && filterNodeId.value !== s.nodeId) continue
    s.onetimeTasks.forEach((cmd, idx) =>
      rows.push({ nodeId: s.nodeId, nodeName: s.name, offline: s.offline, pending: s.pending, idx, cmd }))
  }
  return rows
})
const cronRows = computed<CronRow[]>(() => {
  const rows: CronRow[] = []
  for (const s of visibleStates.value) {
    if (filterNodeId.value !== 'all' && filterNodeId.value !== s.nodeId) continue
    for (const [expr, cmd] of Object.entries(s.cronTasks))
      rows.push({ nodeId: s.nodeId, nodeName: s.name, offline: s.offline, pending: s.pending, expr, cmd })
  }
  return rows
})
// 🚪 停用仓库的平铺行（节点筛选语义与启用表一致）
const disabledOnetimeRows = computed<DisabledOnetimeRow[]>(() => {
  const rows: DisabledOnetimeRow[] = []
  for (const s of visibleStates.value) {
    if (filterNodeId.value !== 'all' && filterNodeId.value !== s.nodeId) continue
    s.disabledOnetime.forEach((cmd, vaultIdx) =>
      rows.push({ nodeId: s.nodeId, nodeName: s.name, offline: s.offline, vaultIdx, cmd }))
  }
  return rows
})
const disabledCronRows = computed<DisabledCronRow[]>(() => {
  const rows: DisabledCronRow[] = []
  for (const s of visibleStates.value) {
    if (filterNodeId.value !== 'all' && filterNodeId.value !== s.nodeId) continue
    for (const [expr, cmd] of Object.entries(s.disabledCron))
      rows.push({ nodeId: s.nodeId, nodeName: s.name, offline: s.offline, expr, cmd })
  }
  return rows
})

const filteredState = computed(() =>
  filterNodeId.value === 'all' ? null : states.value.get(filterNodeId.value) || null)

// -------------------- 客户端（会话级缓存，跨 tab/重开复用） --------------------
const clientCache = new Map<string, AgentClient>()

function getClient(nodeId: string): AgentClient | null {
  return clientCache.get(nodeId) || null
}

/** 确保节点会话可用：打开弹窗走零请求路径，写操作/执行前在此按需握手 */
async function ensureClient(state: NodeTaskState): Promise<AgentClient | null> {
  const cached = getClient(state.nodeId)
  if (cached) return cached
  const node = nodes.value.find(n => n.id === state.nodeId)
  if (!node) return null
  try {
    const client = createClientForNode(node, props.globalConfig, { timeout: 30000 })
    await client.getBaseInfo()
    clientCache.set(state.nodeId, client)
    return client
  } catch (err: any) {
    console.warn(`[${state.name}] 会话握手失败:`, err)
    state.offline = true
    return null
  }
}

// -------------------- 并发拉取（与单节点管理器同款限流：并发 6） --------------------
async function runPool(items: string[], limit: number, worker: (nodeId: string) => Promise<void>) {
  let idx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const nodeId = items[idx++]
      await worker(nodeId)
    }
  })
  await Promise.all(runners)
}

// -------------------- 加载策略（零轮询优先） --------------------
// 任务配置以面板为基准、打开只读 localStorage 镜像（零网络请求）。
// 全量轮询仅在手动刷新时发生：agent ≥0.6.2 的节点做任务 ID 感知双向合并
// （远端独有条目采纳、本地独有条目下发、同任务按修改时间戳裁决、停用仓库拦截），
// 更老的节点维持「远端非空有差异时采纳回镜像」旧语义；
// 本应用的任务增删改/转移后，只对被改动的节点做一次确认性重拉。
const hasFetched = ref(false)

async function loadAll() {
  buildStates()
  const targets = stateList.value.filter(s => !s.isPhp && s.online).map(s => s.nodeId)
  globalLoading.value = true
  try {
    await runPool(targets, 6, (id) => loadNode(id))
    hasFetched.value = true
  } finally {
    globalLoading.value = false
  }
}

/**
 * 拉取单个节点的远端任务数据（含待同步回灌，语义与单节点 TaskManager.loadAllData 对齐）：
 *  - 有待同步标记 → 本地任务清单优先推送主机，成功后消除标记（本地未上送的增删改不被远端冲掉）
 *  - agent ≥0.6.2（任务元数据行契约）→ 任务 ID 感知双向合并：远端独有条目采纳回镜像、
 *    本地独有条目下发节点、同任务按修改时间戳裁决、停用仓库条目拦截并从节点剔除；
 *    远端为空 + 本地非空也自然并入合并（= 手动触发的丢失回灌）
 *  - 旧版 agent → 维持既有语义：远端非空有差异时采纳回镜像（含防复活剔除）；远端为空保留本地记录
 *  - 握手/拉取失败 → offline 态，本地镜像渲染，可手动重试连接
 */
async function loadNode(nodeId: string) {
  const state = states.value.get(nodeId)
  const node = nodes.value.find(n => n.id === nodeId)
  if (!state || !node) return
  state.loading = true
  try {
    let client = getClient(nodeId)
    if (!client) {
      client = createClientForNode(node, props.globalConfig, { timeout: 30000 })
      await client.getBaseInfo()
      clientCache.set(nodeId, client)
    }

    const localOnetime = [...(node.onetimeTasks || [])]
    const localCron = { ...(node.cronTasks || {}) }

    if (state.pending) {
      // 🚧 启动任务写失败不等于离线：旧版 Java（<0.7.2）会用 400 生命周期闩锁拒绝任务表热更新。
      //    分表下发，避免它的 400 把定时任务回灌和节点在线状态一起拖进 offline。
      let onetimePushed = true
      let onetimeEcho: string[] | null = null
      try {
        const resOt = await client.setOneTimeTasks(localOnetime)
        onetimeEcho = resOt.tasks || localOnetime
      } catch (err: any) {
        if (!isOnetimeLifecycleLockError(err)) throw err
        onetimePushed = false
        console.warn(`[${node.name}] 待同步启动任务被旧版 Java 生命周期闩锁拒绝（节点在线）:`, err)
        showToast(onetimeLifecycleLockNotice(`[${node.name}] `), 'info', 6000)
      }
      const resCt = await client.setCronTasks(localCron)
      state.cronTasks = resCt.tasks || localCron
      if (onetimePushed) state.onetimeTasks = onetimeEcho || localOnetime
      try {
        const status = await client.getTaskStatus()
        state.cronActive = !!status?.cron?.active
      } catch { /* 状态拉取失败不影响回灌结果 */ }
      updateNode(nodeId, onetimePushed ? {
        onetimeTasks: state.onetimeTasks,
        cronTasks: state.cronTasks,
        tasksPendingSync: false
      } : {
        onetimeTasks: localOnetime,
        cronTasks: state.cronTasks,
        tasksPendingSync: true
      })
      state.pending = !onetimePushed
      if (onetimePushed) showToast(`[${node.name}] 离线期间的任务修改已同步至主机`, 'success')
    } else {
      const [ot, ct, status] = await Promise.all([
        client.getOneTimeTasks(),
        client.getCronTasks(),
        client.getTaskStatus()
      ])
      const remoteOt = ot.tasks || []
      const remoteCt = ct.tasks || {}

      if (isVersionAtLeast(node.baseinfo?.version, TASK_MERGE_AGENT_VERSION)) {
        // 🔀 ID 感知双向合并：合并结果两端对齐，推送失败的表不回写镜像（留下轮重试）
        const m = mergeNodeTasks({
          localOnetime,
          localCron,
          remoteOnetime: remoteOt,
          remoteCron: remoteCt,
          vaultOnetime: node.disabledOnetimeTasks,
          vaultCron: node.disabledCronTasks
        })
        let otPushOk = true
        let ctPushOk = true
        let otLocked = false
        if (m.nodeOnetimeChanged) {
          try {
            await client.setOneTimeTasks(m.onetime)
          } catch (err: any) {
            otPushOk = false
            if (isOnetimeLifecycleLockError(err)) {
              otLocked = true
              console.warn(`[${node.name}] 启动任务合并结果被旧版 Java 生命周期闩锁拒绝（节点在线，保留本地待同步）:`, err)
            } else {
              console.warn(`[${node.name}] 启动任务合并结果推送失败:`, err)
            }
          }
        }
        if (m.nodeCronChanged) {
          try {
            await client.setCronTasks(m.cron)
          } catch (err: any) {
            ctPushOk = false
            console.warn(`[${node.name}] 定时任务合并结果推送失败:`, err)
          }
        }
        const patch: Partial<AgentNode> = {}
        if (m.mirrorOnetimeChanged && (!m.nodeOnetimeChanged || otPushOk)) patch.onetimeTasks = m.onetime
        if (m.mirrorCronChanged && (!m.nodeCronChanged || ctPushOk)) patch.cronTasks = m.cron
        // 🚧 闩锁拒绝时节点表未更新，但本地合并结果即最新意图：落镜像 + 置待同步，代理升级后自动推送
        if (otLocked) {
          patch.onetimeTasks = m.onetime
          patch.tasksPendingSync = true
        }
        if (Object.keys(patch).length > 0) updateNode(nodeId, patch)
        if (otLocked) state.pending = true
        state.onetimeTasks = m.onetime
        state.cronTasks = m.cron
        if (m.nodeOnetimeChanged || m.nodeCronChanged || m.mirrorOnetimeChanged || m.mirrorCronChanged) {
          const parts: string[] = []
          if (m.stats.adopted) parts.push(`采纳远端 ${m.stats.adopted} 条`)
          if (m.stats.pushed) parts.push(`下发本地 ${m.stats.pushed} 条`)
          if (m.stats.suppressed) parts.push(`拦停用重现 ${m.stats.suppressed} 条`)
          if (m.stats.conflicts) parts.push(`冲突按修改时间裁决 ${m.stats.conflicts} 条`)
          showToast(`[${node.name}] 任务对账：${parts.join('，')}`, 'info')
        }
        if (otLocked) showToast(onetimeLifecycleLockNotice(`[${node.name}] `), 'info', 6000)
      } else {
        // 🚪 旧版 agent（<0.6.2）：维持既有「防复活 + 远端非空整表采纳」语义。
        //    与停用仓库命中的远端条目（启动任务=脚本原文全等；定时=expr+脚本全等）
        //    不回启用区——停用是面板本地语义，节点侧手工贴回、旧版本面板整表写回都不该使其复活。
        //    命中时把剔除后的启用清单立即整表推送回节点（手动刷新 = 面板为准对账），
        //    否则节点会一直执行一个面板已标停用的任务，镜像与节点同步收敛。
        const vaultOtSet = new Set(node.disabledOnetimeTasks || [])
        const vaultCt = node.disabledCronTasks || {}
        const suppressedOt = remoteOt.filter(cmd => vaultOtSet.has(cmd))
        const suppressedCtKeys = Object.keys(remoteCt).filter(e => vaultCt[e] !== undefined && vaultCt[e] === remoteCt[e])
        if (suppressedOt.length > 0 || suppressedCtKeys.length > 0) {
          const cleanOt = remoteOt.filter(cmd => !vaultOtSet.has(cmd))
          const cleanCt: Record<string, string> = {}
          for (const [e, script] of Object.entries(remoteCt)) {
            if (!suppressedCtKeys.includes(e)) cleanCt[e] = script
          }
          let cleanLocked = false
          let cleanErr: any = null
          try {
            await client.setOneTimeTasks(cleanOt)
          } catch (err: any) {
            if (isOnetimeLifecycleLockError(err)) {
              cleanLocked = true
              console.warn(`[${node.name}] 停用任务剔除被旧版 Java 生命周期闩锁拒绝（节点在线，保留待同步）:`, err)
            } else {
              cleanErr = err
            }
          }
          try {
            await client.setCronTasks(cleanCt)
          } catch (err: any) {
            cleanErr = err
          }
          if (cleanErr) throw cleanErr
          state.onetimeTasks = cleanOt
          state.cronTasks = cleanCt
          updateNode(nodeId, {
            onetimeTasks: cleanOt,
            cronTasks: cleanCt,
            ...(cleanLocked ? { tasksPendingSync: true } : {})
          })
          if (cleanLocked) {
            state.pending = true
            showToast(onetimeLifecycleLockNotice(`[${node.name}] 停用任务剔除暂未下发：`), 'info', 6000)
          } else {
            showToast(`[${node.name}] 剔除 ${suppressedOt.length + suppressedCtKeys.length} 个「已停用任务」在节点上的重现（保持停用）`, 'info')
          }
        } else if (remoteOt.length > 0 || Object.keys(remoteCt).length > 0) {
          const remoteChanged =
            JSON.stringify(remoteOt) !== JSON.stringify(localOnetime) ||
            JSON.stringify(remoteCt) !== JSON.stringify(localCron)
          // 仅在远端非空且回写有差异时才镜像，避免每次打开都无谓刷新 updatedAt / 触发云同步
          if (remoteChanged) {
            updateNode(nodeId, { onetimeTasks: remoteOt, cronTasks: remoteCt })
          }
          state.onetimeTasks = remoteOt
          state.cronTasks = remoteCt
        }
      }
      state.cronActive = !!status?.cron?.active
    }
    state.offline = false
    state.loaded = true
  } catch (err: any) {
    console.warn(`[${node.name}] 全局任务中心拉取失败:`, err)
    state.offline = true
    state.loaded = true
  } finally {
    state.loading = false
  }
}

// -------------------- 节点清单写盘（在线推送 / 离线收下待同步） --------------------
/** 写启动任务清单：在线推送主机成功 → 回写镜像并清待同步标记（并对该节点做一次确认性重拉）；
 *  离线/失败 → 本地收下并标记待同步（上线后由守护进程自动推送）；
 *  旧版 Java（<0.7.2）生命周期闩锁 → 节点在线但拒绝热更新，同样本地收下/待同步并提示升级代理 */
async function writeOnetime(state: NodeTaskState, tasks: string[], silent = false): Promise<boolean> {
  const client = await ensureClient(state)
  if (client && !state.offline) {
    try {
      const res = await client.setOneTimeTasks(tasks)
      state.onetimeTasks = res.tasks || tasks
      updateNode(state.nodeId, { onetimeTasks: state.onetimeTasks, tasksPendingSync: false })
      state.pending = false
      if (!silent) showToast(`[${state.name}] 启动任务已保存`, 'success')
      // 🎯 应用改动 → 只轮询被改动的节点（确认写入 + 刷新定时器状态）
      loadNode(state.nodeId).catch(() => {})
      return true
    } catch (err: any) {
      if (isOnetimeLifecycleLockError(err)) {
        // 🚧 节点在线，只是旧版 Java 代理不接受任务表热更新；本地收下并保留待同步标记
        console.warn(`[${state.name}] 启动任务被旧版 Java 生命周期闩锁拒绝（节点在线）:`, err)
        state.onetimeTasks = tasks
        updateNode(state.nodeId, { onetimeTasks: tasks, tasksPendingSync: true })
        state.pending = true
        if (!silent) showToast(onetimeLifecycleLockNotice(`[${state.name}] `), 'info', 6000)
        return false
      }
      console.warn(`[${state.name}] 启动任务推送主机失败:`, err)
    }
  }
  state.onetimeTasks = tasks
  updateNode(state.nodeId, { onetimeTasks: tasks, tasksPendingSync: true })
  state.pending = true
  if (!silent) showToast(`[${state.name}] 主机离线，修改已保存到本地并标记待同步，上线后自动推送`, 'info')
  return false
}

/** 写定时任务清单：语义同 writeOnetime */
async function writeCron(state: NodeTaskState, record: Record<string, string>, silent = false): Promise<boolean> {
  const client = await ensureClient(state)
  if (client && !state.offline) {
    try {
      const res = await client.setCronTasks(record)
      state.cronTasks = res.tasks || record
      updateNode(state.nodeId, { cronTasks: state.cronTasks, tasksPendingSync: false })
      state.pending = false
      if (!silent) showToast(`[${state.name}] 定时任务已保存`, 'success')
      // 🎯 应用改动 → 只轮询被改动的节点
      loadNode(state.nodeId).catch(() => {})
      return true
    } catch (err: any) {
      console.warn(`[${state.name}] 定时任务推送主机失败:`, err)
    }
  }
  state.cronTasks = record
  updateNode(state.nodeId, { cronTasks: record, tasksPendingSync: true })
  state.pending = true
  if (!silent) showToast(`[${state.name}] 主机离线，修改已保存到本地并标记待同步，上线后自动推送`, 'info')
  return false
}

function validateCronExpr(expr: string): boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const allowed = /^[0-9*,/-]+$/
  return parts.every(part => allowed.test(part))
}

// -------------------- Cron 预设 --------------------
// 常用频率的一键预设：列表框选中即替换/填入表达式，仍可手动微调（编辑框始终可自由输入）
const DEFAULT_CRON_EXPR = '0 8 * * *' // 每天 8:00

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '每天 8:00', expr: DEFAULT_CRON_EXPR },
  { label: '每小时整点', expr: '0 * * * *' },
  { label: '每周一 8:00', expr: '0 8 * * 1' },
  { label: '每月 1 号 8:00', expr: '0 8 1 * *' },
  { label: '每分钟', expr: '* * * * *' },
]

const PRESET_CUSTOM = '__custom__'

/** 当前表达式对应的预设（无匹配则回落「自定义」），用于列表框的双向显示 */
function presetOf(expr: string): string {
  const hit = CRON_PRESETS.find(p => p.expr === expr.trim())
  return hit ? hit.expr : PRESET_CUSTOM
}

function applyPreset(current: string, value: string): string {
  return value === PRESET_CUSTOM ? current : value
}

// -------------------- 新增任务（指派目标节点） --------------------
const adding = ref<null | { type: 'onetime' | 'cron' }>(null)
const addNodeId = ref<string>('')
const addExpr = ref<string>('')
const addCmd = ref<string>('')

const customTemplateDecl = computed<TemplateDecl | null>(() => findTemplate('custom') || null)

function openAdd(type: 'onetime' | 'cron') {
  cancelEdit()
  adding.value = { type }
  addNodeId.value = filterNodeId.value !== 'all' ? filterNodeId.value : (visibleStates.value[0]?.nodeId || '')
  // 定时任务默认「每天 8:00」，用户可在列表框选预设或直接手改
  addExpr.value = type === 'cron' ? DEFAULT_CRON_EXPR : ''
  addCmd.value = ''
  // 新增卡片默认是「纯手写」；用户可切到「模板自定义」进入执行单元编排
  tplMode.value = false
  tplApplied.value = false
  tplPresetId.value = ''
  tplUnits.value = []
  tplName.value = ''
  const tpl = customTemplateDecl.value
  tplValues.value = tpl ? initialFieldValues(tpl) : {}
}

async function saveAdd() {
  if (!adding.value) return
  const type = adding.value.type
  const target = states.value.get(addNodeId.value)
  if (!target) {
    showToast('请选择任务所属节点', 'error')
    return
  }
  // 模板配置态：先拦未填项，避免把半成品脚本写进节点
  if (templateFormActive.value && tplMissingFields.value.length) {
    showToast(`请先填写：${tplMissingFields.value.join('、')}`, 'error')
    return
  }
  const cmd = addCmd.value.trim()
  if (!cmd) {
    showToast(templateFormActive.value ? '请先点「生成到命令框」再保存' : '任务内容不能为空', 'error')
    return
  }
  if (type === 'onetime') {
    await writeOnetime(target, [...target.onetimeTasks, cmd])
  } else {
    const expr = addExpr.value.trim()
    if (!validateCronExpr(expr)) {
      showToast('Cron 表达式无效，请使用标准 5 位格式：分 时 日 月 周', 'error')
      return
    }
    if (target.cronTasks[expr] !== undefined || target.disabledCron[expr] !== undefined) {
      showToast(`[${target.name}] 表达式 ${expr} 已被定时任务占用（含停用仓库，可从「已停用任务」区重新启用）`, 'error')
      return
    }
    await writeCron(target, { ...target.cronTasks, [expr]: cmd })
  }
  adding.value = null
  tplApplied.value = false
}

// -------------------- 行内编辑 --------------------
const editingOnetime = ref<{ nodeId: string; idx: number } | null>(null)
const onetimeDraft = ref('')
const editingCron = ref<{ nodeId: string; expr: string } | null>(null)
const cronDraftExpr = ref('')
const cronDraftCmd = ref('')

function startEditOnetime(row: OnetimeRow) {
  adding.value = null
  editingCron.value = null
  editingOnetime.value = { nodeId: row.nodeId, idx: row.idx }
  // 🪪 编辑框不展示任务元数据行（内部身份约定），保存时从原条目接回
  onetimeDraft.value = stripTaskMetaLine(row.cmd)
}

async function saveEditOnetime() {
  const edit = editingOnetime.value
  if (!edit) return
  const state = states.value.get(edit.nodeId)
  if (!state) return
  const cmd = onetimeDraft.value.trim()
  if (!cmd) {
    showToast('任务内容不能为空（如需删除请用删除按钮）', 'error')
    return
  }
  const tasks = [...state.onetimeTasks]
  // 🪪 保留原条目元数据行（id 不变、updated 刷为编辑时刻），防止合并把编辑前后当成两条任务
  tasks[edit.idx] = restampEditedTask(state.onetimeTasks[edit.idx] || '', cmd)
  editingOnetime.value = null
  await writeOnetime(state, tasks)
}

function startEditCron(row: CronRow) {
  adding.value = null
  editingOnetime.value = null
  editingCron.value = { nodeId: row.nodeId, expr: row.expr }
  cronDraftExpr.value = row.expr
  cronDraftCmd.value = stripTaskMetaLine(row.cmd)
}

// 新增/编辑两处的预设列表框：选中预设即写入表达式；改动手输框后自动回落「自定义」
const addExprPreset = computed({
  get: () => presetOf(addExpr.value),
  set: (v: string) => { addExpr.value = applyPreset(addExpr.value, v) }
})
const cronDraftPreset = computed({
  get: () => presetOf(cronDraftExpr.value),
  set: (v: string) => { cronDraftExpr.value = applyPreset(cronDraftExpr.value, v) }
})

// -------------------- 模板自定义（执行单元式） --------------------
// 模板是面板侧的纯数据 + 纯函数（lib/task-templates/），渲染成一段普通 shell 文本后
// 交给原有命令框与保存流程：节点侧不知道模板存在，面板也不新增写盘路径。
//
// 编排模型：模板 = 若干执行单元；每单元 = 条件[]（AND）+ 动作[]（顺序执行）。
// 输入界面默认只展示「一个条件 + 一个动作」，需要时再加；预设组合相当于起手式。
//
// 运行时机不再单独选择：在哪个 Tab 操作就是哪种任务（启动任务 / 定时任务），
// 与「新增」按钮所在 Tab 完全一致——模板只是生成脚本内容，不参与决定任务类型。
const tplMode = ref(false) // 是否处于「模板自定义」模式（否则是纯手写任务）
const tplUnits = ref<UnitSpec[]>([])
const tplPresetId = ref<string>('')
const tplValues = ref<Record<string, FieldValue>>({})
const tplApplied = ref(false) // 已把生成结果送入命令框（此时回到普通编辑态）
const tplName = ref('') // 可选任务名称：写进脚本头「任务：」一行；留空沿用「模板自定义任务」

/** 当前 Tab 决定任务类型（也是脚本头注释里的「运行时机」） */
const tplRunType = computed<'cron' | 'onetime'>(() => activeTab.value)

/** 新增卡片里是否展示「模板配置」而非普通命令框 */
const templateFormActive = computed(() => tplMode.value && !!customTemplateDecl.value && !tplApplied.value)

const tplResult = computed(() => {
  const tpl = customTemplateDecl.value
  if (!tpl) return null
  return renderTemplate({
    template: tpl,
    units: tplUnits.value,
    values: tplValues.value,
    cronExpr: tplRunType.value === 'cron' ? addExpr.value.trim() : undefined,
    taskName: tplName.value
  })
})

/** 单元里用到的块（含重复），用于必填校验 */
function unitBlocks(unit: UnitSpec): Array<{ block: BlockDecl; kind: 'condition' | 'step'; index: number }> {
  const out: Array<{ block: BlockDecl; kind: 'condition' | 'step'; index: number }> = []
  unit.conditions.forEach((id, index) => {
    const block = findBlock(id)
    if (block) out.push({ block, kind: 'condition', index })
  })
  unit.actions.forEach((id, index) => {
    const block = findBlock(id)
    if (block) out.push({ block, kind: 'step', index })
  })
  return out
}

/** 未填的必填项（生成/保存前拦一道，避免把半成品脚本写进节点） */
const tplMissingFields = computed<string[]>(() => {
  if (!templateFormActive.value) return []
  const missing: string[] = []
  const seen = new Set<string>()
  tplUnits.value.forEach((unit, unitIndex) => {
    for (const { block } of unitBlocks(unit)) {
      for (const spec of block.fields) {
        if (!spec.required) continue
        const value = tplValues.value[fieldKey(block.id, spec.key)]
        if (value !== undefined && String(value).trim() !== '') continue
        const label = `单元 ${unitIndex + 1} · ${block.title} · ${spec.label}`
        if (!seen.has(label)) {
          seen.add(label)
          missing.push(label)
        }
      }
    }
  })
  return missing
})

/** 进入模板自定义模式，并把预设组合套用为当前执行单元 */
function enterTemplateMode(presetId = 'github-trigger') {
  const tpl = customTemplateDecl.value
  if (!tpl) return
  tplMode.value = true
  tplApplied.value = false
  // 运行时机由当前 Tab 决定，这里只需保证定时 Tab 有合法表达式
  if (activeTab.value === 'cron') {
    if (tpl.runner?.expr) addExpr.value = tpl.runner.expr
    else if (!validateCronExpr(addExpr.value)) addExpr.value = DEFAULT_CRON_EXPR
  }
  applyPresetCombo(presetId)
}

/** 套用预设组合（只重置执行单元，保留已填字段值，方便换结构后接着填） */
function applyPresetCombo(presetId: string) {
  const tpl = customTemplateDecl.value
  if (!tpl) return
  const preset = unitPresetById(tpl, presetId)
  tplPresetId.value = presetId
  tplUnits.value = preset?.units?.length ? cloneUnits(preset.units) : [createEmptyUnit()]
}

function exitTemplateMode() {
  tplMode.value = false
  tplApplied.value = false
  tplUnits.value = []
  tplPresetId.value = ''
  tplName.value = ''
}

/** checkbox 字段写入：统一存 '1' / '0'，避免空串被当成「未设置」而回落默认值 */
function setCheckbox(blockId: string, key: string, checked: boolean) {
  tplValues.value = { ...tplValues.value, [fieldKey(blockId, key)]: checked ? '1' : '0' }
}

// --- 执行单元增删与选择 ---
function addUnit() {
  tplUnits.value = [...tplUnits.value, createEmptyUnit()]
}

function removeUnit(unitIndex: number) {
  tplUnits.value = tplUnits.value.filter((_, i) => i !== unitIndex)
}

function moveUnit(unitIndex: number, delta: number) {
  const next = [...tplUnits.value]
  const target = unitIndex + delta
  if (target < 0 || target >= next.length) return
  const [item] = next.splice(unitIndex, 1)
  next.splice(target, 0, item)
  tplUnits.value = next
}

function pickBlock(unitIndex: number, kind: 'condition' | 'step', index: number, blockId: string) {
  const unit = tplUnits.value[unitIndex]
  if (!unit) return
  const updated = selectBlock(unit, kind, index, blockId)
  tplUnits.value = tplUnits.value.map((u, i) => (i === unitIndex ? updated : u))
}

function addUnitBlock(unitIndex: number, kind: 'condition' | 'step') {
  const unit = tplUnits.value[unitIndex]
  if (!unit) return
  const defaultId = kind === 'condition' ? 'time-window' : 'log-line'
  const updated = addBlock(unit, kind, defaultId)
  tplUnits.value = tplUnits.value.map((u, i) => (i === unitIndex ? updated : u))
}

function removeUnitBlock(unitIndex: number, kind: 'condition' | 'step', index: number) {
  const unit = tplUnits.value[unitIndex]
  if (!unit) return
  const updated = removeBlock(unit, kind, index)
  tplUnits.value = tplUnits.value.map((u, i) => (i === unitIndex ? updated : u))
}

/** 把生成结果送进命令框：之后就是普通任务，保存走既有流程 */
function applyTemplateToEditor() {
  if (tplMissingFields.value.length) {
    showToast(`请先填写：${tplMissingFields.value.join('、')}`, 'error')
    return
  }
  const result = tplResult.value
  if (!result) return
  addCmd.value = result.script
  // 任务类型跟随当前 Tab，不在这里改写 Tab
  if (tplRunType.value === 'cron' && !validateCronExpr(addExpr.value.trim())) {
    addExpr.value = DEFAULT_CRON_EXPR
  }
  tplApplied.value = true
  showToast('已按模板生成脚本并放入命令框，请核对后保存（可继续手动编辑）', 'success')
}

async function saveEditCron() {
  const edit = editingCron.value
  if (!edit) return
  const state = states.value.get(edit.nodeId)
  if (!state) return
  const expr = cronDraftExpr.value.trim()
  const cmd = cronDraftCmd.value.trim()
  if (!validateCronExpr(expr)) {
    showToast('Cron 表达式无效，请使用标准 5 位格式：分 时 日 月 周', 'error')
    return
  }
  if (!cmd) {
    showToast('任务内容不能为空（如需删除请用删除按钮）', 'error')
    return
  }
  if (expr !== edit.expr && (state.cronTasks[expr] !== undefined || state.disabledCron[expr] !== undefined)) {
    showToast(`[${state.name}] 表达式 ${expr} 已被定时任务占用（含停用仓库）`, 'error')
    return
  }
  const record: Record<string, string> = {}
  for (const [k, v] of Object.entries(state.cronTasks)) {
    if (k !== edit.expr) record[k] = v
  }
  // 🪪 保留原条目元数据行（id 不变、updated 刷为编辑时刻）——同 id 跨表达式在合并时仍是同一条任务
  record[expr] = restampEditedTask(state.cronTasks[edit.expr] || '', cmd)
  editingCron.value = null
  await writeCron(state, record)
}

function cancelEdit() {
  editingOnetime.value = null
  editingCron.value = null
}

// -------------------- 命令框高度自适应 --------------------
// 统一走 lib/auto-grow.ts 与 AutoGrowTextarea 组件：空/短脚本保持紧凑基线（rows="4"），
// 内容变长逐行长高，超过上限后框内滚动。这里只保留「模板生成后刷新高度」的时机控制。
const CMD_MAX_HEIGHT = 380

const addCmdEl = ref<InstanceType<typeof AutoGrowTextarea> | null>(null)

/** 模板生成 / 清空命令框后，让输入框重新按内容量一次高度 */
watch(addCmd, () => nextTick(() => addCmdEl.value?.refresh()))

// -------------------- 删除 --------------------
async function removeOnetime(row: OnetimeRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  if (!(await confirmDialog({
    title: '删除启动任务',
    message: `确定删除节点 [${row.nodeName}] 上的这条启动任务吗？\n${row.cmd.slice(0, 120)}`,
    danger: true
  }))) return
  const tasks = state.onetimeTasks.filter((_, i) => i !== row.idx)
  await writeOnetime(state, tasks)
}

async function removeCron(row: CronRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  if (!(await confirmDialog({
    title: '删除定时任务',
    message: `确定删除节点 [${row.nodeName}] 上的定时任务 ${row.expr} 吗？`,
    danger: true
  }))) return
  const record = { ...state.cronTasks }
  delete record[row.expr]
  await writeCron(state, record)
}

// -------------------- 🚪 停用 / 启用（启用表 ↔ 停用仓库，双区原位移动） --------------------
// 停用仓库是「面板本地语义」：下发/推送/回灌的永远是启用表，仓库内容绝不发往节点——
// 禁用后对节点而言该任务不存在，但面板永久保留脚本可随时重新启用。
// 离线节点沿用离线改动语义：镜像落盘 + tasksPendingSync，上线整表推送后任务才从节点消失。
// 不变量：同一节点「启用表 + 仓库」合计 expr 唯一（纯函数 + 三个入口检查共同保证）。

async function disableOnetime(row: OnetimeRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  const [tasks, vault] = disableOnetimeTask(state.onetimeTasks, state.disabledOnetime, row.idx)
  if (tasks.length === state.onetimeTasks.length) {
    showToast('任务不存在或已变更，请刷新后重试', 'error')
    return
  }
  state.disabledOnetime = vault // 仓库先落镜像（面板真相，独立于推送是否成功）
  updateNode(state.nodeId, { disabledOnetimeTasks: vault })
  const pushed = await writeOnetime(state, tasks, true)
  showToast(pushed
    ? `[${state.name}] 启动任务已停用（节点不再持有该任务）`
    : `[${state.name}] 启动任务已停用（暂未下发节点，已标记待同步；节点上线或代理升级后自动移除）`,
    pushed ? 'success' : 'info')
}

async function disableCron(row: CronRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  const [record, vault] = disableCronTask(state.cronTasks, state.disabledCron, row.expr)
  if (record[row.expr] !== undefined || state.cronTasks[row.expr] === undefined) {
    showToast('任务不存在或已变更，请刷新后重试', 'error')
    return
  }
  state.disabledCron = vault
  updateNode(state.nodeId, { disabledCronTasks: vault })
  const pushed = await writeCron(state, record, true)
  showToast(pushed
    ? `[${state.name}] 定时任务已停用（节点不再执行该任务）`
    : `[${state.name}] 定时任务已停用（主机离线，上线后自动从节点移除）`,
    pushed ? 'success' : 'info')
}

async function enableDisabledOnetime(row: DisabledOnetimeRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  const [tasks, vault] = enableOnetimeTask(state.onetimeTasks, state.disabledOnetime, row.vaultIdx)
  if (vault.length === state.disabledOnetime.length) {
    showToast('任务不存在或已变更，请刷新后重试', 'error')
    return
  }
  state.disabledOnetime = vault
  updateNode(state.nodeId, { disabledOnetimeTasks: vault })
  const pushed = await writeOnetime(state, tasks, true)
  showToast(pushed
    ? `[${state.name}] 启动任务已启用（下发节点，追加在清单末尾）`
    : `[${state.name}] 启动任务已启用（暂未下发节点，已标记待同步；节点上线或代理升级后自动下发）`,
    pushed ? 'success' : 'info')
}

async function enableDisabledCron(row: DisabledCronRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  const [record, vault] = enableCronTask(state.cronTasks, state.disabledCron, row.expr)
  if (Object.keys(vault).length === Object.keys(state.disabledCron).length) {
    showToast(state.cronTasks[row.expr] !== undefined
      ? `[${state.name}] 启用区已存在表达式 ${row.expr} 的定时任务，请先删除或改名`
      : '任务不存在或已变更，请刷新后重试',
      'error')
    return
  }
  state.disabledCron = vault
  updateNode(state.nodeId, { disabledCronTasks: vault })
  const pushed = await writeCron(state, record, true)
  showToast(pushed
    ? `[${state.name}] 定时任务已启用（重新写入节点执行）`
    : `[${state.name}] 定时任务已启用（主机离线，上线后自动下发）`,
    pushed ? 'success' : 'info')
}

// -------------------- 停用仓库：彻底删除（不碰节点，仅面板本地清单） --------------------
async function deleteVaultOnetime(row: DisabledOnetimeRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  if (!(await confirmDialog({
    title: '彻底删除停用的启动任务',
    message: `该任务只保存在面板的停用仓库中（节点从未拥有它）。\n删除后脚本无法恢复：\n${row.cmd.slice(0, 120)}\n\n确定彻底删除吗？`,
    danger: true
  }))) return
  state.disabledOnetime = state.disabledOnetime.filter((_, i) => i !== row.vaultIdx)
  updateNode(state.nodeId, { disabledOnetimeTasks: state.disabledOnetime })
  showToast(`[${state.name}] 已彻底删除该停用任务`, 'success')
}

async function deleteVaultCron(row: DisabledCronRow) {
  const state = states.value.get(row.nodeId)
  if (!state) return
  if (!(await confirmDialog({
    title: '彻底删除停用的定时任务',
    message: `定时任务 ${row.expr} 将从面板停用仓库中移除，删除后无法恢复。确定彻底删除吗？`,
    danger: true
  }))) return
  const vault = { ...state.disabledCron }
  delete vault[row.expr]
  state.disabledCron = vault
  updateNode(state.nodeId, { disabledCronTasks: vault })
  showToast(`[${state.name}] 已彻底删除该停用任务`, 'success')
}

// -------------------- 节点间转移（指派） --------------------
const transfer = ref<null | {
  type: 'onetime' | 'cron'
  nodeId: string
  nodeName: string
  idx?: number
  expr?: string
  cmd: string
  target: string
}>(null)

function openTransferOnetime(row: OnetimeRow) {
  cancelEdit()
  adding.value = null
  transfer.value = { type: 'onetime', nodeId: row.nodeId, nodeName: row.nodeName, idx: row.idx, cmd: row.cmd, target: '' }
}
function openTransferCron(row: CronRow) {
  cancelEdit()
  adding.value = null
  transfer.value = { type: 'cron', nodeId: row.nodeId, nodeName: row.nodeName, expr: row.expr, cmd: row.cmd, target: '' }
}

const transferTargets = computed(() =>
  visibleStates.value.filter(s => s.nodeId !== transfer.value?.nodeId))

// DialogModal v-model 桥接：关窗（取消/遮罩）即丢弃未确认的转移
const transferVisible = computed({
  get: () => !!transfer.value,
  set: (v: boolean) => { if (!v) transfer.value = null }
})

async function doTransfer() {
  const t = transfer.value
  if (!t || !t.target) return
  const src = states.value.get(t.nodeId)
  const dst = states.value.get(t.target)
  if (!src || !dst) return
  const dstNode = nodes.value.find(n => n.id === t.target)

  if (t.type === 'onetime') {
    if (t.idx === undefined || src.onetimeTasks[t.idx] === undefined) return
    const srcTasks = src.onetimeTasks.filter((_, i) => i !== t.idx)
    const dstTasks = [...dst.onetimeTasks, t.cmd]
    transfer.value = null
    // 双端写盘：目标写入 + 源移除（任一端离线/代理拒绝热更新走待同步）
    const [dstOk, srcOk] = await Promise.all([
      writeOnetime(dst, dstTasks, true),
      writeOnetime(src, srcTasks, true)
    ])
    showToast(`启动任务已从 [${t.nodeName}] 转移至 [${dstNode?.name || t.target}]${(dstOk && srcOk) ? '' : '（含未下发端，已标记待同步）'}`, (dstOk && srcOk) ? 'success' : 'info')
  } else {
    if (t.expr === undefined) return
    if (dst.cronTasks[t.expr] !== undefined || dst.disabledCron[t.expr] !== undefined) {
      showToast(`[${dst.name}] 已存在表达式 ${t.expr} 的定时任务（含停用仓库），请先修改目标节点的该表达式`, 'error')
      return
    }
    const srcRecord = { ...src.cronTasks }
    delete srcRecord[t.expr]
    const dstRecord = { ...dst.cronTasks, [t.expr]: t.cmd }
    transfer.value = null
    await Promise.all([
      writeCron(dst, dstRecord, true),
      writeCron(src, srcRecord, true)
    ])
    showToast(`定时任务已从 [${t.nodeName}] 转移至 [${dstNode?.name || t.target}]${(dst.offline || src.offline) ? '（含离线端，已标记待同步）' : ''}`, 'success')
  }
  // 转移后如果筛选还停在源节点，任务会「消失」——回落到全部让用户看到转移结果
  if (filterNodeId.value === t.nodeId) filterNodeId.value = 'all'
}

// -------------------- 节点级操作（筛选态工具条） --------------------
async function triggerOnetime(state: NodeTaskState) {
  const client = await ensureClient(state)
  if (!client || state.offline) {
    showToast(`[${state.name}] 主机离线，无法立即执行；修改会保留，待上线后可执行`, 'error')
    return
  }
  if (!(await confirmDialog({
    title: '执行启动任务',
    message: `确定在节点 [${state.name}] 上立即执行全部 ${state.onetimeTasks.length} 条启动任务吗？`
  }))) return
  try {
    const res = await client.triggerOneTimeTasks()
    showToast(`[${state.name}] 启动任务已执行 ${res.executed ?? state.onetimeTasks.length} 条`, 'success')
  } catch (err: any) {
    showToast(`[${state.name}] 执行失败: ${err?.message || err}`, 'error')
  }
}

function jumpToNodeTasks(nodeId: string) {
  emit('tasks', nodeId)
}

// -------------------- 刷新 / 关闭 --------------------
async function refresh() {
  if (editingOnetime.value || editingCron.value || adding.value || transfer.value) {
    const go = await confirmDialog({
      title: '放弃未保存的修改？',
      message: '当前有未保存的任务编辑，刷新将丢弃这些修改，确定继续吗？',
      danger: true
    })
    if (!go) return
  }
  await loadAll()
}

async function retryNode(nodeId: string) {
  await loadNode(nodeId)
}

function close() {
  emit('update:visible', false)
  emit('close')
}

// -------------------- 弹窗生命周期 --------------------
// 🎯 打开只读本地镜像（零网络请求）：全量轮询交给手动刷新与 taskDaemon 例行维护
watch(() => props.visible, (val) => {
  if (val) {
    activeTab.value = 'onetime'
    cancelEdit()
    adding.value = null
    transfer.value = null
    buildStates()
  }
}, { immediate: true })
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="gtc-overlay" @click.self="close">
        <div class="gtc-modal">
          <div class="gtc-header">
            <div class="gtc-title" data-ai-id="ai-gtcenter-title">
              <span class="icon">🗂️</span>
              <span>全局任务中心</span>
            </div>
            <div class="gtc-status">
              <span class="badge pending" v-if="globalLoading">🔄 拉取中...</span>
              <span class="badge inactive" v-else-if="!hasFetched" title="当前显示面板本地缓存的任务清单（配置以面板为准）；点击右上角 🔄 核对节点实际配置">📋 本地缓存</span>
              <span class="badge inactive" v-else>启动 {{ totalOnetime }} 条 · 定时 {{ totalCron }} 条</span>
            </div>
            <button class="close-btn" data-ai-id="ai-gtcenter-close" @click="close">✕</button>
          </div>

          <div class="gtc-tabs">
            <button
              class="tab-btn"
              :class="{ active: activeTab === 'onetime' }"
              @click="activeTab = 'onetime'; cancelEdit(); adding = null"
            >
              🚀 启动任务 ({{ totalOnetime }})
            </button>
            <button
              class="tab-btn"
              :class="{ active: activeTab === 'cron' }"
              @click="activeTab = 'cron'; cancelEdit(); adding = null"
            >
              ⏰ 定时任务 ({{ totalCron }})
            </button>
            <span class="spacer"></span>
            <button class="refresh-btn" data-ai-id="ai-gtcenter-refresh" @click="refresh" :disabled="globalLoading">🔄</button>
          </div>

          <div class="gtc-content">
            <!-- 工具条：新增任务 / 节点筛选 / 筛选态节点操作 -->
            <div class="gtc-toolbar">
              <button class="btn small primary" data-ai-id="ai-gtcenter-add" @click="openAdd(activeTab)">
                ➕ 新增{{ activeTab === 'onetime' ? '启动任务' : '定时任务' }}
              </button>
              <select v-model="filterNodeId" class="node-filter" data-ai-id="ai-gtcenter-filter" title="按节点筛选任务">
                <option value="all">全部节点</option>
                <option v-for="s in visibleStates" :key="s.nodeId" :value="s.nodeId">
                  {{ s.name }}{{ s.offline ? '（离线）' : '' }}
                </option>
              </select>
              <template v-if="filteredState">
                <span class="badge offline" v-if="filteredState.offline">📴 离线 · 缓存</span>
                <span class="badge pending" v-else-if="filteredState.pending" title="任务修改尚未下发节点（主机离线或节点代理不支持热更新），已保存在本地并会自动重试">⏳ 待同步</span>
                <span class="badge active" v-else-if="activeTab === 'cron' && filteredState.cronActive === true">⚡ 定时器运行中</span>
                <span class="badge inactive" v-else-if="activeTab === 'cron' && filteredState.cronActive === false">⏸️ 定时器已停止</span>
                <button v-if="filteredState.offline" class="btn small" @click="retryNode(filteredState.nodeId)">🔌 重试连接</button>
                <button v-if="activeTab === 'onetime'" class="btn small" @click="triggerOnetime(filteredState)" :disabled="filteredState.offline"
                  title="执行该节点的全部启动任务">
                  ▶️ 立即执行
                </button>
                <span class="action-spacer"></span>
                <button class="btn small" @click="jumpToNodeTasks(filteredState.nodeId)" title="打开该节点的任务管理（含执行日志）">📋 节点管理</button>
              </template>
            </div>

            <!-- 新增任务表单（指派目标节点） -->
            <div v-if="adding" class="editor-card">
              <div class="editor-title">➕ 新增{{ adding.type === 'onetime' ? '启动任务' : '定时任务' }}</div>
              <div class="editor-row">
                <label class="editor-label">指派节点:</label>
                <select v-model="addNodeId" class="node-filter">
                  <option v-for="s in visibleStates" :key="s.nodeId" :value="s.nodeId">
                    {{ s.name }}{{ s.offline ? '（离线）' : '' }}
                  </option>
                </select>
                <label class="editor-label">创建方式:</label>
                <select
                  :value="tplMode ? 'custom' : ''"
                  class="cron-preset-select"
                  data-ai-id="ai-gtcenter-template"
                  title="模板自定义：用执行单元自由组合条件与动作；选「手动输入」则直接写脚本"
                  @change="($event.target as HTMLSelectElement).value === 'custom' ? enterTemplateMode() : exitTemplateMode()"
                >
                  <option value="">✍️ 手动输入脚本</option>
                  <option v-for="t in TEMPLATES" :key="t.id" :value="t.id">🧩 {{ t.name }}</option>
                </select>
              </div>

              <!-- 模板自定义：预设组合（运行时机由当前 Tab 决定，不再单独选择） -->
              <template v-if="templateFormActive && customTemplateDecl">
                <div class="editor-row">
                  <label class="editor-label" :title="customTemplateDecl.desc">
                    预设组合<span class="tpl-hint-dot">ⓘ</span>:
                  </label>
                  <select
                    :value="tplPresetId"
                    class="cron-preset-select"
                    data-ai-id="ai-gtcenter-preset"
                    :title="customTemplateDecl.desc"
                    @change="applyPresetCombo(($event.target as HTMLSelectElement).value)"
                  >
                    <option v-for="p in customTemplateDecl.presets" :key="p.id" :value="p.id">{{ p.name }}</option>
                  </select>
                  <span class="tpl-note">
                    当前在「{{ tplRunType === 'cron' ? '定时任务' : '启动任务' }}」Tab：
                    {{ tplRunType === 'cron' ? '按 Cron 表达式运行' : '节点启动时执行一次' }}
                  </span>
                </div>
              </template>

              <!-- Cron 表达式（仅定时任务 Tab 需要；任务类型由 Tab 决定） -->
              <div v-if="tplRunType === 'cron'" class="editor-row">
                <label class="editor-label">Cron 表达式:</label>
                <select v-model="addExprPreset" class="cron-preset-select" data-ai-id="ai-gtcenter-cron-preset" title="选择常用频率预设，或选「自定义」后手动输入">
                  <option v-for="p in CRON_PRESETS" :key="p.expr" :value="p.expr">{{ p.label }}（{{ p.expr }}）</option>
                  <option :value="PRESET_CUSTOM">自定义…</option>
                </select>
                <input v-model="addExpr" class="cron-expr-input" placeholder="分 时 日 月 周，如 */5 * * * *" />
              </div>

              <!-- 🧩 执行单元列表：每单元 = 条件[] + 动作[]，字段表单完全由积木声明驱动 -->
              <div v-if="templateFormActive" class="tpl-form">
                <div class="editor-row">
                  <label class="editor-label" title="可选：任务名称会写进脚本头「任务：」一行（列表预览也显示它）；留空沿用「模板自定义任务」">
                    任务名称:
                  </label>
                  <input
                    v-model="tplName"
                    data-ai-id="ai-gtcenter-name"
                    class="cron-expr-input"
                    maxlength="60"
                    placeholder="可选，如「每日隧道巡检」；默认：模板自定义任务"
                  />
                </div>
                <div v-for="(unit, unitIndex) in tplUnits" :key="unitIndex" class="tpl-unit">
                  <div class="tpl-unit-head">
                    <span class="tpl-unit-title">执行单元 {{ unitIndex + 1 }}</span>
                    <span class="tpl-unit-summary">
                      {{ unit.conditions.length ? `${unit.conditions.length} 个条件（全部成立才执行）` : '无条件（直接执行）' }}
                      · {{ unit.actions.length }} 个动作
                    </span>
                    <span class="action-spacer"></span>
                    <button class="btn-icon" title="上移" :disabled="unitIndex === 0" @click="moveUnit(unitIndex, -1)">⬆️</button>
                    <button class="btn-icon" title="下移" :disabled="unitIndex === tplUnits.length - 1" @click="moveUnit(unitIndex, 1)">⬇️</button>
                    <button class="btn-icon danger" title="删除该执行单元" @click="removeUnit(unitIndex)">🗑️</button>
                  </div>

                  <!-- 条件区 / 动作区：宽屏并排，窄屏自动堆叠 -->
                  <div class="tpl-sections">
                    <!-- 条件区 -->
                    <div class="tpl-section">
                      <div class="tpl-section-title">
                        条件
                        <button class="tpl-add-btn" title="为这个执行单元再加一个条件（多个条件是「且」关系）" @click="addUnitBlock(unitIndex, 'condition')">➕ 加条件</button>
                      </div>
                      <p v-if="unit.conditions.length === 0" class="tpl-empty-hint">没有条件 → 本单元每次都执行</p>
                      <div v-for="(blockId, condIndex) in unit.conditions" :key="`c${condIndex}`" class="tpl-block">
                        <div class="tpl-block-head">
                          <select
                            :value="blockId"
                            class="tpl-select"
                            :title="findBlock(blockId)?.desc"
                            @change="pickBlock(unitIndex, 'condition', condIndex, ($event.target as HTMLSelectElement).value)"
                          >
                            <option v-for="b in blocksOf('condition')" :key="b.id" :value="b.id">{{ b.title }}</option>
                          </select>
                          <button class="btn-icon danger tpl-remove" title="移除这个条件" @click="removeUnitBlock(unitIndex, 'condition', condIndex)">✕</button>
                        </div>
                        <template v-if="findBlock(blockId)">
                          <TemplateFieldForm
                            :block="findBlock(blockId)!"
                            :values="tplValues"
                            @set-checkbox="setCheckbox"
                          />
                        </template>
                      </div>
                    </div>

                    <!-- 动作区 -->
                    <div class="tpl-section">
                      <div class="tpl-section-title">
                        动作
                        <button class="tpl-add-btn" title="为这个执行单元再加一个动作（按顺序执行）" @click="addUnitBlock(unitIndex, 'step')">➕ 加动作</button>
                      </div>
                      <p v-if="unit.actions.length === 0" class="tpl-empty-hint">没有动作 → 本单元不会做任何事，请至少加一个</p>
                      <div v-for="(blockId, actIndex) in unit.actions" :key="`a${actIndex}`" class="tpl-block">
                        <div class="tpl-block-head">
                          <select
                            :value="blockId"
                            class="tpl-select"
                            :title="findBlock(blockId)?.desc"
                            @change="pickBlock(unitIndex, 'step', actIndex, ($event.target as HTMLSelectElement).value)"
                          >
                            <option v-for="b in blocksOf('step')" :key="b.id" :value="b.id">{{ b.title }}</option>
                          </select>
                          <button class="btn-icon danger tpl-remove" title="移除这个动作" @click="removeUnitBlock(unitIndex, 'step', actIndex)">✕</button>
                        </div>
                        <template v-if="findBlock(blockId)">
                          <TemplateFieldForm
                            :block="findBlock(blockId)!"
                            :values="tplValues"
                            @set-checkbox="setCheckbox"
                          />
                        </template>
                      </div>
                    </div>
                  </div>
                </div>

                <button class="btn small tpl-add-unit" data-ai-id="ai-gtcenter-add-unit" @click="addUnit">➕ 再加一个执行单元</button>

                <div v-if="tplMissingFields.length" class="tpl-warn">
                  ⚠️ 还缺必填项：{{ tplMissingFields.join('、') }}
                </div>
                <div v-if="tplResult?.errors.length" class="tpl-warn">
                  ⚠️ {{ tplResult.errors.join('；') }}
                </div>
                <ul v-if="tplResult?.notes.length" class="tpl-notes">
                  <li v-for="(n, i) in tplResult.notes" :key="i">{{ n }}</li>
                </ul>
                <details class="tpl-preview" data-ai-id="ai-gtcenter-script-preview">
                  <summary>🔍 预览生成的脚本（{{ (tplResult?.script.length || 0) }} 字符）</summary>
                  <pre class="tpl-preview-body">{{ tplResult?.script || '' }}</pre>
                </details>
                <ul v-if="customTemplateDecl?.warnings?.length" class="tpl-notes tpl-warnings">
                  <li v-for="(w, i) in customTemplateDecl.warnings" :key="i">{{ w }}</li>
                </ul>
              </div>

              <AutoGrowTextarea
                v-if="!templateFormActive"
                ref="addCmdEl"
                data-ai-id="ai-gtcenter-cmd"
                v-model="addCmd"
                :rows="4"
                :max-height="CMD_MAX_HEIGHT"
                textarea-class="task-editor"
                placeholder="命令 / 脚本（支持多行，整段作为一个命令提交执行；框高随内容自动伸缩）"
              />

              <div class="editor-actions">
                <button v-if="templateFormActive" data-ai-id="ai-gtcenter-apply" class="btn small primary" @click="applyTemplateToEditor">
                  🧩 生成到命令框
                </button>
                <button class="btn small primary" @click="saveAdd">💾 保存</button>
                <button v-if="tplApplied" data-ai-id="ai-gtcenter-regen" class="btn small" @click="applyTemplateToEditor">🔄 重新生成</button>
                <button class="btn small" @click="adding = null">取消</button>
              </div>
            </div>

            <!-- 启动任务平铺列表 -->
            <template v-if="activeTab === 'onetime'">
              <div v-if="onetimeRows.length === 0" class="gtc-empty">
                <template v-if="visibleStates.length === 0">
                  <p>暂无可管理任务的节点</p>
                  <p class="hint">添加节点后，可在这里集中查看和管理所有节点的启动任务与定时任务</p>
                </template>
                <template v-else>
                  <p>{{ filterNodeId === 'all' ? '所有节点都没有启动任务' : '该节点暂无启动任务' }}</p>
                  <p class="hint">点击上方「➕ 新增启动任务」创建，创建时可指派到任意节点</p>
                </template>
              </div>
              <div v-for="row in onetimeRows" :key="`${row.nodeId}:${row.idx}`" class="task-row">
                <div class="task-row-main">
                  <button
                    class="node-chip"
                    :class="{ offline: row.offline, pending: row.pending }"
                    :title="row.offline ? '节点离线，显示本地缓存；点击筛选该节点' : '点击筛选该节点'"
                    @click="filterNodeId = row.nodeId"
                  >{{ row.offline ? '📴' : row.pending ? '⏳' : '📦' }} {{ row.nodeName }}</button>
                  <TaskScriptPreview :text="row.cmd" />
                  <div class="row-actions">
                    <button class="btn-icon" title="编辑" @click="startEditOnetime(row)">✏️</button>
                    <button class="btn-icon" title="停用（脚本保留在面板，节点不再持有该任务）" @click="disableOnetime(row)">⏸️</button>
                    <button class="btn-icon" title="转移到其他节点" @click="openTransferOnetime(row)">🔀</button>
                    <button class="btn-icon danger" title="删除（面板与节点都不再保留）" @click="removeOnetime(row)">🗑️</button>
                  </div>
                </div>
                <div v-if="editingOnetime && editingOnetime.nodeId === row.nodeId && editingOnetime.idx === row.idx" class="row-editor">
                  <AutoGrowTextarea
                    data-ai-id="ai-gtcenter-onetime-editor"
                    v-model="onetimeDraft"
                    :rows="6"
                    :max-height="CMD_MAX_HEIGHT"
                    textarea-class="task-editor"
                    placeholder="命令 / 脚本（支持多行，整段作为一个命令提交执行）"
                  />
                  <div class="editor-actions">
                    <button class="btn small primary" @click="saveEditOnetime">💾 保存</button>
                    <button class="btn small" @click="cancelEdit">取消</button>
                  </div>
                </div>
              </div>

              <!-- 🚪 已停用任务：面板本地仓库（节点永不持有其中的任务），可重新启用或彻底删除 -->
              <details v-if="disabledOnetimeRows.length" class="gtc-disabled-zone" data-ai-id="ai-gtcenter-disabled-zone">
                <summary>🚪 已停用启动任务（{{ disabledOnetimeRows.length }}）· 这些任务不再发往节点，点开查看</summary>
                <div v-for="row in disabledOnetimeRows" :key="`${row.nodeId}:${row.vaultIdx}`" class="task-row">
                  <div class="task-row-main">
                    <span class="node-chip static-chip" :title="row.offline ? '节点离线' : ''">{{ row.offline ? '📴' : '📦' }} {{ row.nodeName }}</span>
                    <TaskScriptPreview :text="row.cmd" />
                    <div class="row-actions">
                      <button class="btn-icon" title="重新启用（下发节点，追加在清单末尾）" @click="enableDisabledOnetime(row)">▶️</button>
                      <button class="btn-icon danger" title="彻底删除（从面板停用仓库移除，脚本无法恢复）" @click="deleteVaultOnetime(row)">🗑️</button>
                    </div>
                  </div>
                </div>
              </details>
            </template>

            <!-- 定时任务平铺列表 -->
            <template v-else>
              <div v-if="cronRows.length === 0" class="gtc-empty">
                <template v-if="visibleStates.length === 0">
                  <p>暂无可管理任务的节点</p>
                  <p class="hint">添加节点后，可在这里集中查看和管理所有节点的启动任务与定时任务</p>
                </template>
                <template v-else>
                  <p>{{ filterNodeId === 'all' ? '所有节点都没有定时任务' : '该节点暂无定时任务' }}</p>
                  <p class="hint">点击上方「➕ 新增定时任务」创建，创建时可指派到任意节点</p>
                </template>
              </div>
              <div v-for="row in cronRows" :key="`${row.nodeId}:${row.expr}`" class="task-row">
                <div class="task-row-main">
                  <button
                    class="node-chip"
                    :class="{ offline: row.offline, pending: row.pending }"
                    :title="row.offline ? '节点离线，显示本地缓存；点击筛选该节点' : '点击筛选该节点'"
                    @click="filterNodeId = row.nodeId"
                  >{{ row.offline ? '📴' : row.pending ? '⏳' : '📦' }} {{ row.nodeName }}</button>
                  <span class="cron-expr">{{ row.expr }}</span>
                  <TaskScriptPreview :text="row.cmd" />
                  <div class="row-actions">
                    <button class="btn-icon" title="编辑" @click="startEditCron(row)">✏️</button>
                    <button class="btn-icon" title="停用（保留在面板，节点不再执行该任务）" @click="disableCron(row)">⏸️</button>
                    <button class="btn-icon" title="转移到其他节点" @click="openTransferCron(row)">🔀</button>
                    <button class="btn-icon danger" title="删除（面板与节点都不再保留）" @click="removeCron(row)">🗑️</button>
                  </div>
                </div>
                <div v-if="editingCron && editingCron.nodeId === row.nodeId && editingCron.expr === row.expr" class="row-editor">
                  <div class="editor-row">
                    <label class="editor-label">表达式:</label>
                    <select v-model="cronDraftPreset" class="cron-preset-select" title="选择常用频率预设，或选「自定义」后手动输入">
                      <option v-for="p in CRON_PRESETS" :key="p.expr" :value="p.expr">{{ p.label }}（{{ p.expr }}）</option>
                      <option :value="PRESET_CUSTOM">自定义…</option>
                    </select>
                    <input v-model="cronDraftExpr" class="cron-expr-input" placeholder="分 时 日 月 周" />
                  </div>
                  <AutoGrowTextarea
                    data-ai-id="ai-gtcenter-cron-editor"
                    v-model="cronDraftCmd"
                    :rows="6"
                    :max-height="CMD_MAX_HEIGHT"
                    textarea-class="task-editor"
                    placeholder="命令 / 脚本（支持多行）"
                  />
                  <div class="editor-actions">
                    <button class="btn small primary" @click="saveEditCron">💾 保存</button>
                    <button class="btn small" @click="cancelEdit">取消</button>
                  </div>
                </div>
              </div>

              <!-- 🚪 已停用定时任务：面板本地仓库（节点不执行其中的任务），可重新启用或彻底删除 -->
              <details v-if="disabledCronRows.length" class="gtc-disabled-zone" data-ai-id="ai-gtcenter-disabled-zone">
                <summary>🚪 已停用定时任务（{{ disabledCronRows.length }}）· 这些任务不再发往节点，点开查看</summary>
                <div v-for="row in disabledCronRows" :key="`${row.nodeId}:${row.expr}`" class="task-row">
                  <div class="task-row-main">
                    <span class="node-chip static-chip" :title="row.offline ? '节点离线' : ''">{{ row.offline ? '📴' : '📦' }} {{ row.nodeName }}</span>
                    <span class="cron-expr">{{ row.expr }}</span>
                    <TaskScriptPreview :text="row.cmd" />
                    <div class="row-actions">
                      <button class="btn-icon" title="重新启用（重新写入节点执行）" @click="enableDisabledCron(row)">▶️</button>
                      <button class="btn-icon danger" title="彻底删除（从面板停用仓库移除，无法恢复）" @click="deleteVaultCron(row)">🗑️</button>
                    </div>
                  </div>
                </div>
              </details>
            </template>
          </div>

          <div class="gtc-footer">
            <label
              class="daemon-poll-toggle"
              :class="{ paused: !daemonPolling }"
              :title="daemonPollToggleTitle"
            >
              <input
                v-model="daemonPolling"
                type="checkbox"
                data-ai-id="ai-gtcenter-daemon-poll"
              />
              <span>{{ daemonPolling ? '⚡ 后台轮询：进行中' : '⏸️ 后台轮询：已暂停' }}</span>
            </label>
            <label
              class="daemon-poll-toggle daemon-interval-box"
              :class="{ paused: !daemonPolling }"
              title="⏱️ 任务维护轮询周期（可调）：保存即生效重排节拍，欠账时间戳保留；节点探测周期在「设置 → 通用设置」、云同步开关与周期在 WebDAV 登录弹窗"
            >
              <span>⏱️</span>
              <select
                v-model.number="daemonIntervalMin"
                data-ai-id="ai-gtcenter-daemon-interval"
                class="daemon-interval-select"
                :disabled="!daemonPolling"
              >
                <option v-for="m in POLL_INTERVAL_OPTIONS" :key="m" :value="m">每 {{ m }} 分钟</option>
              </select>
            </label>
            <span>任务配置以面板为基准（打开不轮询）；🔄 手动刷新与后台轮询对在线节点做双向合并对账（agent 0.6.2+）</span>
            <span>{{ nodes.length }} 个节点 · 启动任务 {{ totalOnetime }} 条 · 定时任务 {{ totalCron }} 条<template v-if="totalDisabled"> · 🚪 已停用 {{ totalDisabled }} 条</template></span>
          </div>
        </div>
      </div>
    </Transition>

    <!-- 🔀 节点转移对话框（DialogModal z-index --z-dialog 高于本弹窗，可正常叠加） -->
    <DialogModal
      v-model="transferVisible"
      title="🔀 转移任务到其他节点"
      width="small"
      confirm-text="转移"
      @confirm="doTransfer"
    >
      <div v-if="transfer" class="transfer-body">
        <p class="transfer-desc">
          将这条{{ transfer.type === 'onetime' ? '启动任务' : '定时任务' }}从
          <strong>[{{ transfer.nodeName }}]</strong> 转移到其他节点：
        </p>
        <pre class="task-cmd transfer-cmd">{{ stripTaskMetaLine(transfer.cmd) }}</pre>
        <select v-model="transfer.target" class="node-filter" style="width: 100%;">
          <option value="" disabled>选择目标节点</option>
          <option v-for="s in transferTargets" :key="s.nodeId" :value="s.nodeId">
            {{ s.name }}{{ s.offline ? '（离线，上线后自动推送）' : '' }}
          </option>
        </select>
        <p v-if="transfer.type === 'onetime'" class="transfer-note">
          ⚠️ 启动任务写入目标节点后，是否立即执行取决于代理端启动任务语义（0.5.7+ 代理仅首次设置时执行）。
        </p>
      </div>
    </DialogModal>
  </Teleport>
</template>

<style scoped>
.gtc-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.5);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--z-modal-base);
  padding: 20px;
}
.gtc-modal {
  width: 95%;
  max-width: 1100px;
  height: 85vh;
  background: var(--card);
  border-radius: 20px;
  box-shadow: 0 20px 40px rgba(0,0,0,0.2);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--text);
}
.gtc-header {
  display: flex;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
}
.gtc-title {
  font-size: 1.2rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}
.gtc-status { margin-left: 20px; }
.badge {
  padding: 4px 10px;
  border-radius: 20px;
  font-size: 0.8rem;
  font-weight: 500;
  white-space: nowrap;
}
.badge.active {
  background: var(--chip-online-bg);
  color: var(--chip-online-text);
}
.badge.inactive {
  background: var(--surface-2);
  color: var(--muted);
}
.badge.offline {
  background: var(--chip-offline-bg);
  color: var(--chip-offline-text);
}
.badge.pending {
  background: var(--chip-syncing-bg);
  color: var(--chip-syncing-text, var(--text));
}
.close-btn {
  margin-left: auto;
  background: none;
  border: none;
  font-size: 1.5rem;
  cursor: pointer;
  color: var(--muted);
}
.gtc-tabs {
  display: flex;
  align-items: center;
  padding: 8px 20px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
}
.tab-btn {
  padding: 8px 16px;
  border: none;
  background: none;
  font-weight: 500;
  color: var(--muted);
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.tab-btn.active {
  color: var(--primary);
  border-bottom-color: var(--primary);
}
.spacer { flex: 1; }
.refresh-btn {
  background: none;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  padding: 6px 12px;
  cursor: pointer;
  color: var(--text);
}
.refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* 内容区用 block 布局 + 子元素 margin，天然规避 flex 子项被压缩成空格子的裁切问题 */
.gtc-content {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px;
}
.gtc-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.action-spacer { flex: 1; }
.btn.small {
  padding: 4px 12px;
  font-size: 0.8rem;
}
.node-filter {
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--btn-bg);
  color: var(--text);
  font-size: 0.85rem;
  max-width: 240px;
}
/* 任务行：节点徽章 + 内容 + 操作，窄屏自动换行 */
.task-row {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 8px;
}
.task-row-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.node-chip {
  flex-shrink: 0;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 3px 10px;
  border-radius: 20px;
  border: 1px solid var(--chip-syncing-border);
  background: var(--chip-syncing-bg);
  color: var(--chip-syncing-text, var(--primary));
  font-size: 0.78rem;
  font-weight: 500;
  cursor: pointer;
}
.node-chip.offline {
  background: var(--chip-offline-bg);
  border-color: var(--chip-offline-border);
  color: var(--chip-offline-text);
}
.node-chip.pending {
  background: var(--chip-syncing-bg);
  border-color: var(--chip-syncing-border);
}
.node-chip:hover {
  filter: brightness(1.08);
}
/* 任务行里的脚本预览由 TaskScriptPreview 自持样式；此处只服务转移对话框 */
.task-cmd {
  margin: 0;
  font-family: monospace;
  font-size: 0.85rem;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text);
  flex: 1;
  min-width: 0;
}
.cron-expr {
  font-family: monospace;
  font-weight: 600;
  font-size: 0.82rem;
  flex-shrink: 0;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--surface-3);
  border: 1px solid var(--border);
}
.row-actions {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}
.btn-icon {
  background: none;
  border: none;
  cursor: pointer;
  font-size: 0.9rem;
  padding: 5px 6px;
  border-radius: 4px;
  color: var(--muted);
}
.btn-icon:hover {
  background: var(--surface-3);
  color: var(--text);
}
.btn-icon.danger:hover {
  color: var(--danger);
}
/* 行内编辑 / 新增表单卡片 */
.row-editor, .editor-card {
  margin-top: 8px;
  padding: 10px 12px;
  background: var(--btn-bg);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.editor-card {
  margin-bottom: 12px;
  background: var(--surface-2);
}
.editor-title {
  font-weight: 600;
  font-size: 0.9rem;
}
.editor-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.editor-label {
  font-size: 0.82rem;
  color: var(--muted);
  flex-shrink: 0;
}
.editor-actions {
  display: flex;
  gap: 8px;
}
.task-editor {
  width: 100%;
  /* 高度由 JS 按内容写入内联 height（见 growEditor）：空/短脚本取 rows="4" 基线，
     长脚本逐行长高，超过 CMD_MAX_HEIGHT 后框内滚动。此处只给默认上限兜底。 */
  max-height: 380px;
  overflow-y: auto;
  padding: 8px 12px;
  font-family: monospace;
  font-size: 0.85rem;
  line-height: 1.5;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  resize: vertical;
  background: var(--btn-bg);
  color: var(--text);
  outline: none;
  box-sizing: border-box;
}
.task-editor:focus, .cron-expr-input:focus {
  border-color: var(--primary);
}
.cron-expr-input {
  flex: 1;
  min-width: 180px;
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--btn-bg);
  color: var(--text);
  font-family: monospace;
  outline: none;
}
/* Cron 预设列表框：与表达式输入框同高并排，窄屏自动换行 */
.cron-preset-select {
  flex: 0 1 auto;
  min-width: 190px;
  max-width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--btn-bg);
  color: var(--text);
  font-size: 0.85rem;
  outline: none;
}
.cron-preset-select:focus {
  border-color: var(--primary);
}
/* 🧩 执行单元编排区：单元卡片 → 条件区 / 动作区 → 块卡片 + 字段（紧凑排布，尽量少占竖向空间） */
.tpl-note {
  font-size: 0.76rem;
  color: var(--muted);
}
.tpl-hint-dot {
  font-size: 0.72rem;
  opacity: 0.55;
  margin-left: 3px;
}
.tpl-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tpl-unit {
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--surface-2);
  padding: 6px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tpl-unit-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-bottom: 4px;
  border-bottom: 1px dashed var(--border);
}
.tpl-unit-title {
  font-weight: 600;
  font-size: 0.84rem;
}
.tpl-unit-summary {
  font-size: 0.74rem;
  color: var(--muted);
}
/* 条件/动作两区并排：宽屏下一行放两块，窄屏自动堆叠 */
.tpl-sections {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 8px;
  align-items: start;
}
.tpl-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.tpl-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--muted);
}
.tpl-add-btn {
  background: none;
  border: 1px dashed var(--border-strong);
  border-radius: 6px;
  color: var(--primary);
  font-size: 0.72rem;
  padding: 1px 7px;
  cursor: pointer;
}
.tpl-add-btn:hover {
  background: var(--surface-3);
}
.tpl-add-unit {
  align-self: flex-start;
}
.tpl-empty-hint {
  margin: 0;
  font-size: 0.76rem;
  color: var(--muted);
  font-style: italic;
}
.tpl-block {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--btn-bg);
  overflow: hidden;
}
.tpl-block-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  flex-wrap: wrap;
  font-size: 0.84rem;
}
/* 移除按钮紧跟标题（下拉）同一行，不单独起一行；说明文字则独占下一行 */
.tpl-remove {
  flex: 0 0 auto;
}
.tpl-select {
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.82rem;
  max-width: 220px;
}
/* 块内字段表单由 TemplateFieldForm 自持样式（栅格 + 紧凑输入框） */
.tpl-warn {
  font-size: 0.78rem;
  color: var(--danger);
  line-height: 1.6;
}
.tpl-notes {
  margin: 0;
  padding-left: 18px;
  font-size: 0.76rem;
  color: var(--muted);
  line-height: 1.7;
}
.tpl-warnings {
  color: var(--chip-syncing-text, var(--primary));
}
.tpl-preview summary {
  cursor: pointer;
  font-size: 0.8rem;
  color: var(--primary);
}
.tpl-preview-body {
  margin: 6px 0 0;
  max-height: 260px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-3);
  font-size: 0.74rem;
  line-height: 1.45;
  white-space: pre;
}
.gtc-empty {
  text-align: center;
  color: var(--muted);
  padding: 60px 20px;
}
.gtc-empty .hint {
  font-size: 0.85rem;
  margin-top: 8px;
}
.gtc-footer {
  padding: 8px 20px;
  border-top: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.8rem;
  color: var(--muted);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
}
/* 🎛️ 页脚「后台轮询」开关芯片：暂停态虚线弱化，文案随状态切换 */
.daemon-poll-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  font-size: 0.8rem;
  color: var(--text);
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
  user-select: none;
}
.daemon-poll-toggle input {
  flex-shrink: 0;
  cursor: pointer;
}
.daemon-poll-toggle.paused {
  color: var(--muted);
  background: transparent;
  border-style: dashed;
}
/* ⚙️ 页脚「周期」选择器：与开关芯片同款胶囊外观，暂停态同步弱化禁用 */
.daemon-interval-box {
  gap: 4px;
}
.daemon-interval-select {
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
  padding: 0 2px;
  outline: none;
  max-width: 120px;
}
.daemon-interval-select:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}
.daemon-interval-select option {
  color: var(--text);
  background: var(--surface-2);
}
/* 🚪 停用任务仓库：虚框折叠区 + 弱化行 —— 内容只在面板镜像里，不下发/不上云之外的任何通道 */
.gtc-disabled-zone {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
  padding: 6px 10px;
  border: 1px dashed var(--border-strong);
  border-radius: 10px;
  background: var(--surface-2);
}
.gtc-disabled-zone summary {
  cursor: pointer;
  font-size: 0.8rem;
  color: var(--muted);
  user-select: none;
}
.gtc-disabled-zone summary:hover {
  color: var(--text);
}
.gtc-disabled-zone .task-row {
  opacity: 0.72;
}
.node-chip.static-chip {
  cursor: default;
}
/* 转移对话框内容 */
.transfer-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.transfer-desc {
  margin: 0;
  line-height: 1.7;
}
.transfer-cmd {
  max-height: 120px;
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface-3);
}
.transfer-note {
  margin: 0;
  font-size: 0.8rem;
  color: var(--muted);
  line-height: 1.6;
}
.modal-enter-active, .modal-leave-active { transition: opacity 0.2s; }
.modal-enter-from, .modal-leave-to { opacity: 0; }

/* 📱 移动端：全屏弹窗 + 任务行换行收纳 */
@media (max-width: 768px) {
  .gtc-overlay {
    padding: 0;
  }
  .gtc-modal {
    width: 100%;
    height: 100%;
    max-width: none;
    border-radius: 0;
  }
  .gtc-header { padding: 12px 14px; }
  .gtc-title { font-size: 1.05rem; }
  .gtc-status { margin-left: 8px; }
  .gtc-content { padding: 12px 12px 16px; }
  .close-btn { min-width: 40px; min-height: 40px; }
  .task-row-main {
    flex-wrap: wrap;
  }
  /* 移动端：脚本预览独占一行（子组件根节点，需 :deep 才能匹配到） */
  :deep(.task-cmd-wrap) {
    flex: 1 1 100%;
    order: 3;
  }
  .node-chip { order: 1; }
  .row-actions { order: 2; margin-left: auto; }
  .btn-icon { min-width: 36px; min-height: 36px; }
  .node-filter { max-width: none; }
}
</style>
