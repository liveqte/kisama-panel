<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { createClientForNode, type AgentClient } from '../lib/agent-client'
import type { AgentNode, OnetimeTaskLog ,CronTaskLog } from '../types'
import { useNodes } from '../composables/useNodes'
import { useToast } from '../composables/useToast'
import { useConfirm } from '../composables/useConfirm'
import AutoGrowTextarea from './AutoGrowTextarea.vue'
import TaskScriptPreview from './TaskScriptPreview.vue'
import {
  applyCronPreset,
  CRON_PRESETS,
  CRON_PRESET_CUSTOM,
  cronPresetOf,
  DEFAULT_CRON_EXPR,
  addOnetimeTask,
  removeCronTask as removeCronEntry,
  removeOnetimeTask,
  restampEditedTask,
  isOnetimeLifecycleLockError,
  mergeNodeTasks,
  onetimeLifecycleLockNotice,
  stripTaskMetaLine,
  TASK_MERGE_AGENT_VERSION,
  updateOnetimeTask,
  upsertCronTask
} from '../lib/task-tasks'
import { isVersionAtLeast } from '../lib/version'

const { showToast } = useToast()
const { confirmDialog } = useConfirm()

const props = defineProps<{
  node: AgentNode
  visible: boolean
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
}>()

// -------------------- 配置加载保存--------------------
const { updateNode } = useNodes()

// 缓存每个节点的任务数据
interface TaskSnapshot {
  onetimeTasks: string[]
  cronTasks: Record<string, string>
  taskStatus: any
  logSummary: any
  onetimeLogs: OnetimeTaskLog[]
  cronLogs: CronTaskLog[]
}

const snapshotMap = new Map<string, TaskSnapshot>()
const client = ref<AgentClient | null>(null)
const loading = ref(false)
const activeTab = ref<'onetime' | 'cron'>('onetime')

// 当前显示的数据（从快照恢复或初始化）
const onetimeLogs = ref<OnetimeTaskLog[]>([])
const cronLogs = ref<CronTaskLog[]>([])

// 🔌 离线/加载失败状态：握手失败或拉取失败时置位，
// 界面以本地缓存的任务列表渲染（restoreSnapshot 已填充）并给出明确提示
const isOffline = ref(false)
const loadError = ref<string | null>(null)

// 🔁 本地任务改动待同步标记（持久化在节点对象上，刷新页面不丢）：
// 离线期间收下的增删改、以及旧版 Java 生命周期闩锁拒绝的热更新在此期间持续显示提示，
// 推送成功后由 loadAllData 消除
const hasPendingTasks = computed(() => !!props.node.tasksPendingSync)

// ------ 💡 新增：日志展开/收起状态管理 ------
const expandedOnetimeLogs = ref<Record<number, boolean>>({})
const expandedCronLogs = ref<Record<number, boolean>>({})

function toggleOnetimeLog(idx: number) {
  expandedOnetimeLogs.value[idx] = !expandedOnetimeLogs.value[idx]
}

function toggleCronLog(idx: number) {
  expandedCronLogs.value[idx] = !expandedCronLogs.value[idx]
}
// ------------------------------------------

// 编辑状态（不需要缓存）
// ⚠️ 任务语义与「全局任务中心」保持一致：**一条任务 = 一段完整（可多行）脚本**，
//    不再是早期「一行一个命令」——后者会把全局任务中心创建的多行脚本编辑后拆成多条任务。
//    因此增删改都按「条」操作，列表不做按行拆分，也无需整段批量编辑模式。
const editingOnetime = ref<number | null>(null) // 正在行内编辑的任务下标
const onetimeDraft = ref('')
const addingOnetime = ref(false)
const newOnetimeCmd = ref('')
const cronInputExpr = ref(DEFAULT_CRON_EXPR)
const cronInputCmd = ref('')
/** 定时任务行内编辑：记录被编辑条目的原表达式（作为稳定键） */
const editingCronExpr = ref<string | null>(null)
const cronDraftExpr = ref('')
const cronDraftCmd = ref('')
const logLimit = ref(50)

//-------------------- 是否为加密会话（以代理端 x-encrypted 模式位为准）--------------------
// isPlaintextMode/isPlainAuthMode 是实例上的非响应式属性，computed 直接依赖会被缓存不刷新；
// 握手完成后主动落入响应式 ref 驱动状态显示。
const connMode = ref<'unknown' | 'encrypted' | 'plain' | 'debug'>('unknown')
const encryptionStatus = computed(() => {
  if (!client.value) return '未连接'
  // 🌟 DEBUG / plain 均为明文会话，醒目提示
  if (connMode.value === 'debug') return '🔓 明文会话 (DEBUG)'
  if (connMode.value === 'plain') return '🔓 明文会话 (plain)'
  return client.value.Encryption ? '🔒 加密会话' : '🔓 明文会话'
})

// 保存当前节点数据到快照
function saveSnapshot(targetId?: string) {
  const nodeId = targetId || props.node?.id
  if (!nodeId) return
  
  snapshotMap.set(nodeId, {
    onetimeTasks: [...onetimeTasks.value],
    cronTasks: { ...cronTasks.value },
    taskStatus: taskStatus.value ? { ...taskStatus.value } : null,
    logSummary: logSummary.value ? { ...logSummary.value } : null,
    onetimeLogs: [...onetimeLogs.value],
    cronLogs: [...cronLogs.value],
  })
}

// 从快照恢复或初始化
function restoreSnapshot() {
  const nodeId = props.node.id
  const snap = snapshotMap.get(nodeId)
  if (snap) {
    onetimeTasks.value = snap.onetimeTasks
    cronTasks.value = snap.cronTasks
    taskStatus.value = snap.taskStatus
    logSummary.value = snap.logSummary
    onetimeLogs.value = snap.onetimeLogs
    cronLogs.value = snap.cronLogs
  } else {
    // 初始化空数据
    onetimeTasks.value = props.node.onetimeTasks || []
    cronTasks.value = props.node.cronTasks || {}
    taskStatus.value = null
    logSummary.value = null
    onetimeLogs.value = []
    cronLogs.value = []
  }
  // 🔁 本地有待同步改动时，节点上持久化的任务列表（localStorage）即为最新事实，
  // 覆盖内存快照里可能陈旧的任务列表（日志/运行状态仍用快照）
  if (props.node.tasksPendingSync) {
    onetimeTasks.value = props.node.onetimeTasks || []
    cronTasks.value = props.node.cronTasks || {}
  }
}

// 监听节点切换
watch(() => props.node?.id, async (newId, oldId) => {
  if (oldId) {
    saveSnapshot(oldId)
  }
  
  if (newId) {
    restoreSnapshot()
    cancelEditOnetime()
    cancelAddOnetime()
    cancelEditCronTask()
    
    // 切换节点时清空旧节点的展开状态
    expandedOnetimeLogs.value = {}
    expandedCronLogs.value = {}
    
    if (props.visible) {
      // 🔀 initClient 已内含 loadAllData（直接打目标接口，不再二次拉取）
      await initClient()
    }
  }
})
// -------------------- -------------------------------
const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void
  (e: 'close'): void
}>()

// -------------------- 客户端与状态 --------------------
// 任务数据
const onetimeTasks = ref<string[]>([])
const cronTasks = ref<Record<string, string>>({})
const taskStatus = ref<any>(null)
const logSummary = ref<any>(null)

// -------------------- 初始化客户端 --------------------
/** 会话运行模式（x-encrypted 嗅探结果）同步到响应式 ref 驱动状态徽章显示 */
function applyConnMode() {
  if (!client.value) { connMode.value = 'unknown'; return }
  if (client.value.isPlaintextMode) connMode.value = 'debug'
  else if (client.value.isPlainAuthMode) connMode.value = 'plain'
  else connMode.value = 'encrypted'
}

async function initClient() {
  client.value = createClientForNode(props.node, props.globalConfig, { timeout: 30000 })
  // 🔀 零预备请求策略：不再预热 /api/baseinfo —— 会话新鲜（工厂按 lastConnected 预热/共享
  //    会话归档命中）时首个业务请求直达，0 条多余请求；缺会话/过期无法解密时 AgentClient
  //    内部单飞补握手并重试一次，调用方无感；真离线时首轮即失败（并行超时），不再先把
  //    baseinfo 挂满 30s。失败按旧握手失败语义置空客户端走本地缓存渲染。
  try {
    await loadAllData()
    if (isOffline.value) {
      // 首轮即失败：等同旧握手失败，写操作直接走本地待同步路径
      client.value = null
      connMode.value = 'unknown'
    } else {
      // 会话模式位随首个响应落定 → 同步进响应式 ref 驱动状态显示
      applyConnMode()
    }
  } catch (e) {
    console.error('任务管理器初始化失败:', e)
    client.value = null
    connMode.value = 'unknown'
    isOffline.value = true
  }
}

// 加载所有数据
async function loadAllData() {
  // 🔌 主机离线：不发任何请求，立即以本地 localStorage 恢复的任务列表渲染
  // （restoreSnapshot 已填充 onetimeTasks/cronTasks）；日志与运行状态为远端独有
  // 数据，明确提示离线，而不是静默空白 + 误导性的「定时器已停止」
  if (!client.value) {
    isOffline.value = true
    loadError.value = null
    loading.value = false
    return
  }
  loading.value = true
  loadError.value = null
  try {
    const [ot, ct, status, summary, otLogs, ctLogs] = await Promise.all([
      client.value.getOneTimeTasks(),
      client.value.getCronTasks(),
      client.value.getTaskStatus(),
      client.value.getLogSummary(),
      client.value.getOneTimeLogs(logLimit.value),
      client.value.getCronLogs(logLimit.value)
    ])

    const remoteOnetime = ot.tasks || []
    const remoteCron = ct.tasks || {}
    const isRemoteEmpty = remoteOnetime.length === 0 && Object.keys(remoteCron).length === 0

    // 🔁 待同步回灌：离线期间收下的任务增删改，在握手成功后推送至主机并消除标记。
    //    本地待同步改动优先于远端——即使远端已有任务清单，也不能让它把本地
    //    尚未上送的新增/删除冲掉；推送失败则保留标记，下次打开/刷新再试。
    if (props.node.tasksPendingSync) {
      // 🚧 启动/定时分表回灌：旧版 Java（<0.7.2）会用 400 生命周期闩锁拒绝启动任务表，
      //    节点仍在线——不能让它连累定时任务回灌或把整页判成离线。
      let onetimePushed = true
      let onetimeEcho: string[] | null = null
      try {
        const resOt = await client.value.setOneTimeTasks(onetimeTasks.value)
        onetimeEcho = resOt.tasks || onetimeTasks.value
      } catch (pushErr: any) {
        if (!isOnetimeLifecycleLockError(pushErr)) {
          console.error('待同步任务推送失败:', pushErr)
          showToast(`离线期间的任务修改推送失败，已保留待同步标记: ${pushErr?.message || pushErr}`, 'error')
          throw pushErr
        }
        onetimePushed = false
        console.warn('待同步启动任务被旧版 Java 生命周期闩锁拒绝（节点在线，保留待同步标记）:', pushErr)
        showToast(onetimeLifecycleLockNotice('待同步任务暂未下发：'), 'info', 6000)
      }
      const resCt = await client.value.setCronTasks(cronTasks.value)
      cronTasks.value = resCt.tasks || cronTasks.value
      if (onetimePushed) onetimeTasks.value = onetimeEcho || onetimeTasks.value
      updateNode(props.node.id, onetimePushed ? {
        onetimeTasks: onetimeTasks.value,
        cronTasks: cronTasks.value,
        tasksPendingSync: false
      } : {
        cronTasks: cronTasks.value,
        tasksPendingSync: true
      })
      if (onetimePushed) showToast('离线期间的任务修改已同步至主机', 'success')
    } else if (isVersionAtLeast(props.node.baseinfo?.version, TASK_MERGE_AGENT_VERSION)) {
      // 🔀 agent 0.6.2 任务元数据行契约：ID 感知双向合并（远端独有条目采纳回镜像、本地独有下发、
      //    同任务按修改时间戳裁决、停用仓库拦截并从节点剔除；远端为空+本地非空自然并入=回灌）。
      //    推送失败的表不回写镜像，留下轮重试。
      const m = mergeNodeTasks({
        localOnetime: onetimeTasks.value,
        localCron: cronTasks.value,
        remoteOnetime: remoteOnetime,
        remoteCron: remoteCron,
        vaultOnetime: props.node.disabledOnetimeTasks,
        vaultCron: props.node.disabledCronTasks
      })
      let otPushOk = true
      let ctPushOk = true
      let otLocked = false
      if (m.nodeOnetimeChanged) {
        try {
          await client.value.setOneTimeTasks(m.onetime)
        } catch (pushErr: any) {
          otPushOk = false
          if (isOnetimeLifecycleLockError(pushErr)) {
            otLocked = true
            console.warn('启动任务合并结果被旧版 Java 生命周期闩锁拒绝（节点在线，保留本地待同步）:', pushErr)
          } else {
            console.warn('启动任务合并结果推送失败:', pushErr)
          }
        }
      }
      if (m.nodeCronChanged) {
        try {
          await client.value.setCronTasks(m.cron)
        } catch (pushErr: any) {
          ctPushOk = false
          console.warn('定时任务合并结果推送失败:', pushErr)
        }
      }
      const patch: Partial<AgentNode> = {}
      if (m.mirrorOnetimeChanged && (!m.nodeOnetimeChanged || otPushOk)) patch.onetimeTasks = m.onetime
      if (m.mirrorCronChanged && (!m.nodeCronChanged || ctPushOk)) patch.cronTasks = m.cron
      // 🚧 闩锁拒绝时节点表未更新，但本地合并结果就是用户的最新意图：落镜像并置待同步，
      //    代理升级/节点重启后由后台维护整表推送，绝不因 400 丢掉本地修改。
      if (otLocked) {
        patch.onetimeTasks = m.onetime
        patch.tasksPendingSync = true
      }
      if (Object.keys(patch).length > 0) updateNode(props.node.id, patch)
      onetimeTasks.value = m.onetime
      cronTasks.value = m.cron
      if (m.nodeOnetimeChanged || m.nodeCronChanged || m.mirrorOnetimeChanged || m.mirrorCronChanged) {
        const parts: string[] = []
        if (m.stats.adopted) parts.push(`采纳远端 ${m.stats.adopted} 条`)
        if (m.stats.pushed) parts.push(`下发本地 ${m.stats.pushed} 条`)
        if (m.stats.suppressed) parts.push(`拦停用重现 ${m.stats.suppressed} 条`)
        if (m.stats.conflicts) parts.push(`冲突按修改时间裁决 ${m.stats.conflicts} 条`)
        showToast(`任务对账：${parts.join('，')}`, 'info')
      }
      if (otLocked) showToast(onetimeLifecycleLockNotice(), 'info', 6000)
    } else if (!isRemoteEmpty) {
      // 🚪 防复活：与停用仓库命中（启动=脚本原文全等；定时=expr+脚本全等）的远端条目
      //    不写回启用表，并把剔除后的启用清单整表推回节点（本页刷新 = 面板为准对账），
      //    否则节点会一直执行一个面板已标停用的任务（节点侧手工贴回/旧版本面板整表写回）。
      const vaultOtSet = new Set(props.node.disabledOnetimeTasks || [])
      const vaultCt = props.node.disabledCronTasks || {}
      const suppressedOt = remoteOnetime.filter(cmd => vaultOtSet.has(cmd))
      const suppressedCtKeys = Object.keys(remoteCron).filter(e => vaultCt[e] !== undefined && vaultCt[e] === remoteCron[e])
      if (suppressedOt.length > 0 || suppressedCtKeys.length > 0) {
        const cleanOt = remoteOnetime.filter(cmd => !vaultOtSet.has(cmd))
        const cleanCt: Record<string, string> = {}
        for (const [e, script] of Object.entries(remoteCron)) {
          if (!suppressedCtKeys.includes(e)) cleanCt[e] = script
        }
        let cleanLocked = false
        let cleanErr: any = null
        try {
          await client.value.setOneTimeTasks(cleanOt)
        } catch (pushErr: any) {
          if (isOnetimeLifecycleLockError(pushErr)) {
            cleanLocked = true
            console.warn('停用任务剔除被旧版 Java 生命周期闩锁拒绝（节点在线，保留待同步）:', pushErr)
          } else {
            cleanErr = pushErr
          }
        }
        try {
          await client.value.setCronTasks(cleanCt)
        } catch (pushErr: any) {
          cleanErr = pushErr
        }
        if (cleanErr) {
          showToast(`停用任务剔除推送失败: ${cleanErr?.message || cleanErr}`, 'error')
        } else if (cleanLocked) {
          showToast(onetimeLifecycleLockNotice('停用任务剔除暂未下发：'), 'info', 6000)
        } else {
          showToast(`已剔除 ${suppressedOt.length + suppressedCtKeys.length} 个「已停用任务」在节点上的重现（保持停用）`, 'info')
        }
        onetimeTasks.value = cleanOt
        cronTasks.value = cleanCt
        updateNode(props.node.id, {
          onetimeTasks: cleanOt,
          cronTasks: cleanCt,
          ...(cleanLocked ? { tasksPendingSync: true } : {})
        })
      } else {
        onetimeTasks.value = remoteOnetime
        cronTasks.value = remoteCron

        updateNode(props.node.id, {
          onetimeTasks: onetimeTasks.value,
          cronTasks: cronTasks.value
        })
        console.log('已同步远端任务数据到本地')
      }
    } else {
      console.log('远端任务为空，保留本地已有记录')
    }

    taskStatus.value = status
    logSummary.value = summary
    onetimeLogs.value = (otLogs.logs as OnetimeTaskLog[]) || []
    cronLogs.value = (ctLogs.logs as CronTaskLog[]) || []
    isOffline.value = false

    // 💡 重新拉取数据时，重置展开状态，防止索引错位
    expandedOnetimeLogs.value = {}
    expandedCronLogs.value = {}

    saveSnapshot()  
  } catch (err: any) {
    console.error('加载任务数据失败:', err)
    // 🔌 拉取失败（连接中断/超时等）：任务列表仍保留 restoreSnapshot 恢复的本地数据，
    // 给出可见的错误提示而不是只写 console
    isOffline.value = true
    loadError.value = `加载任务数据失败: ${err?.message || err}（任务列表为本地缓存）`
  } finally {
    loading.value = false
  }
}

// -------------------- 启动任务操作（按「条」增删改，支持多行脚本） --------------------
/**
 * 统一写盘：与全局任务中心同一套语义。
 *  - 主机在线：推送成功 → 回写镜像并清待同步标记
 *  - 主机离线/推送失败：本地收下 + 标记待同步，上线后由 loadAllData 自动推送
 *  - 旧版 Java（<0.7.2）生命周期闩锁：节点在线但拒绝热更新，同样本地收下 + 待同步，
 *    提示升级代理而不是误报「主机离线」
 */
async function applyOnetimeTasks(tasks: string[], successMsg: string) {
  onetimeTasks.value = tasks
  if (client.value) {
    try {
      const res = await client.value.setOneTimeTasks(tasks)
      onetimeTasks.value = res.tasks || tasks
      updateNode(props.node.id, { onetimeTasks: onetimeTasks.value, tasksPendingSync: false })
      showToast(successMsg, 'success')
      await loadAllData()
      return
    } catch (err: any) {
      if (isOnetimeLifecycleLockError(err)) {
        // 🚧 旧版 Java（<0.7.2）生命周期闩锁：节点在线，任务表无法热更新（不是离线）。
        //    本地收下并保留待同步标记，代理升级后由后台维护自动推送。
        console.warn('启动任务被旧版 Java 生命周期闩锁拒绝（节点在线，保留本地并标记待同步）:', err)
        updateNode(props.node.id, { onetimeTasks: tasks, tasksPendingSync: true })
        showToast(onetimeLifecycleLockNotice(), 'info', 6000)
        return
      }
      console.warn('启动任务推送主机失败，已收下并标记待同步:', err)
    }
  }
  updateNode(props.node.id, { onetimeTasks: tasks, tasksPendingSync: true })
  showToast('主机离线，修改已保存到本地并标记待同步，上线后自动推送', 'info')
}

function startAddOnetime() {
  editingOnetime.value = null
  newOnetimeCmd.value = ''
  addingOnetime.value = true
}

function cancelAddOnetime() {
  addingOnetime.value = false
  newOnetimeCmd.value = ''
}

async function saveAddOnetime() {
  const cmd = newOnetimeCmd.value.trim()
  if (!cmd) {
    showToast('任务内容不能为空', 'error')
    return
  }
  addingOnetime.value = false
  newOnetimeCmd.value = ''
  await applyOnetimeTasks(addOnetimeTask(onetimeTasks.value, cmd), '启动任务已添加')
}

function startEditOnetime(idx: number) {
  addingOnetime.value = false
  editingOnetime.value = idx
  // 🪪 编辑框不展示任务元数据行（内部身份约定），保存时从原条目接回
  onetimeDraft.value = stripTaskMetaLine(onetimeTasks.value[idx] ?? '')
}

function cancelEditOnetime() {
  editingOnetime.value = null
  onetimeDraft.value = ''
}

async function saveEditOnetime(idx: number) {
  const cmd = onetimeDraft.value.trim()
  if (!cmd) {
    showToast('任务内容不能为空（如需删除请用删除按钮）', 'error')
    return
  }
  editingOnetime.value = null
  onetimeDraft.value = ''
  // 🪪 保留原条目元数据行（id 不变、updated 刷为编辑时刻），防止合并把编辑前后当成两条任务
  await applyOnetimeTasks(
    updateOnetimeTask(onetimeTasks.value, idx, restampEditedTask(onetimeTasks.value[idx] || '', cmd)),
    '启动任务已保存'
  )
}

async function removeOnetime(idx: number) {
  const cmd = onetimeTasks.value[idx] ?? ''
  if (!(await confirmDialog({
    title: '删除启动任务',
    message: `确定删除这条启动任务吗？\n${cmd.slice(0, 120)}`,
    danger: true
  }))) return
  if (editingOnetime.value === idx) cancelEditOnetime()
  await applyOnetimeTasks(removeOnetimeTask(onetimeTasks.value, idx), '启动任务已删除')
}

async function triggerOnetime() {
  if (!client.value) {
    showToast('主机离线，无法立即执行任务；可保存后待上线再执行', 'error')
    return
  }
  if (!(await confirmDialog({ title: '执行启动任务', message: '确定立即执行所有启动任务吗？' }))) return
  try {
    await client.value.triggerOneTimeTasks()
    await loadAllData()
  } catch (err: any) {
    showToast(`执行失败: ${err.message}`, 'error')
  }
}

// -------------------- 定时任务操作（一条 = 表达式 + 一段可多行脚本） --------------------
function validateCronExpr(expr: string): boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return false

  const allowed = /^[0-9*,/-]+$/
  return parts.every(part => allowed.test(part))
}

// 新增/编辑两处的预设列表框（与全局任务中心共用 CRON_PRESETS）：
// 选中预设即写入表达式；改动手输框后自动回落「自定义」
const cronInputPreset = computed({
  get: () => cronPresetOf(cronInputExpr.value),
  set: (v: string) => { cronInputExpr.value = applyCronPreset(cronInputExpr.value, v) }
})
const cronDraftPreset = computed({
  get: () => cronPresetOf(cronDraftExpr.value),
  set: (v: string) => { cronDraftExpr.value = applyCronPreset(cronDraftExpr.value, v) }
})

/** 统一写盘：语义同 applyOnetimeTasks */
async function applyCronTasks(record: Record<string, string>, successMsg: string) {
  cronTasks.value = record
  if (client.value) {
    try {
      const res = await client.value.setCronTasks(record)
      cronTasks.value = res.tasks || record
      updateNode(props.node.id, { cronTasks: cronTasks.value, tasksPendingSync: false })
      showToast(successMsg, 'success')
      await loadAllData()
      return
    } catch (err: any) {
      console.warn('定时任务推送主机失败，已收下并标记待同步:', err)
    }
  }
  updateNode(props.node.id, { cronTasks: record, tasksPendingSync: true })
  showToast('主机离线，修改已保存到本地并标记待同步，上线后自动推送', 'info')
}

async function addCronTask() {
  const expr = cronInputExpr.value.trim()
  const cmd = cronInputCmd.value.trim()

  if (!expr || !cmd) {
    showToast('请填写 Cron 表达式和命令', 'info')
    return
  }
  if (!validateCronExpr(expr)) {
    showToast('Cron 表达式格式无效，请使用标准5位格式：分 时 日 月 周', 'info')
    return
  }
  if (cronTasks.value[expr] !== undefined || props.node.disabledCronTasks?.[expr] !== undefined) {
    showToast(`表达式 ${expr} 已被定时任务占用（含停用仓库，可从全局任务中心重新启用）`, 'error')
    return
  }
  cronInputExpr.value = DEFAULT_CRON_EXPR
  cronInputCmd.value = ''
  await applyCronTasks(upsertCronTask(cronTasks.value, expr, cmd, props.node.disabledCronTasks), '定时任务已添加')
}

function startEditCronTask(expr: string) {
  editingCronExpr.value = expr
  cronDraftExpr.value = expr
  cronDraftCmd.value = stripTaskMetaLine(cronTasks.value[expr] ?? '')
}

function cancelEditCronTask() {
  editingCronExpr.value = null
  cronDraftExpr.value = ''
  cronDraftCmd.value = ''
}

async function saveEditCronTask() {
  const original = editingCronExpr.value
  if (original === null) return
  const expr = cronDraftExpr.value.trim()
  const cmd = cronDraftCmd.value.trim()
  if (!validateCronExpr(expr)) {
    showToast('Cron 表达式格式无效，请使用标准5位格式：分 时 日 月 周', 'error')
    return
  }
  if (!cmd) {
    showToast('任务内容不能为空（如需删除请用删除按钮）', 'error')
    return
  }
  if (expr !== original && (cronTasks.value[expr] !== undefined || props.node.disabledCronTasks?.[expr] !== undefined)) {
    showToast(`表达式 ${expr} 已被定时任务占用（含停用仓库）`, 'error')
    return
  }
  const cleaned = removeCronEntry(cronTasks.value, original)
  cancelEditCronTask()
  // 🪪 保留原条目元数据行（id 不变、updated 刷为编辑时刻）——同 id 跨表达式在合并时仍是同一条任务
  await applyCronTasks(
    upsertCronTask(cleaned, expr, restampEditedTask(cronTasks.value[original] ?? '', cmd), props.node.disabledCronTasks),
    '定时任务已保存'
  )
}

async function removeCronTask(expr: string) {
  if (!(await confirmDialog({
    title: '删除定时任务',
    message: `确定删除定时任务 ${expr} 吗？`,
    danger: true
  }))) return
  if (editingCronExpr.value === expr) cancelEditCronTask()
  await applyCronTasks(removeCronEntry(cronTasks.value, expr), '定时任务已删除')
}

// -------------------- 日志操作 --------------------
async function clearLogs(type: 'onetime' | 'cron') {
  if (!client.value) {
    showToast('主机离线，无法清空主机侧日志', 'error')
    return
  }
  if (!(await confirmDialog({ title: '清空日志', message: `确定清空${type === 'onetime' ? '启动任务' : '定时任务'}日志吗？`, danger: true }))) return
  try {
    if (type === 'onetime') {
      await client.value!.clearOneTimeLogs()
      onetimeLogs.value = []
      expandedOnetimeLogs.value = {}
    } else {
      await client.value!.clearCronLogs()
      cronLogs.value = []
      expandedCronLogs.value = {}
    }
    await loadAllData()
  } catch (err: any) {
    showToast(`清空失败: ${err.message}`, 'error')
  }
}

// -------------------- 工具函数 --------------------
function formatTimestamp(ts: string): string {
  try {
    return new Date(ts).toLocaleString('zh-CN')
  } catch {
    return ts
  }
}

function truncate(str: string, maxLen = 60): string {
  if (!str) return ''
  return str.length > maxLen ? str.slice(0, maxLen) + '…' : str
}

function close() {
  emit('update:visible', false)
  emit('close')
}

// -------------------- 监听弹窗打开 --------------------
watch(() => props.visible, async (val) => {
  if (val) {
    restoreSnapshot()
    // 🔀 initClient 已内含 loadAllData（直接打目标接口，不再二次拉取）
    await initClient()
  }
}, { immediate: true })

async function refresh() {
  // 🔌 离线状态下刷新 = 重试连接：重建客户端并直接拉取远端数据（initClient 内含 loadAllData）
  if (!client.value) {
    await initClient()
    return
  }
  await loadAllData()
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="taskmanager-overlay" @click.self="close">
        <div class="taskmanager-modal">
          <div class="tm-header">
            <div class="tm-title" data-ai-id="ai-taskmanager-title">
              <span class="icon">📋</span>
              <span>{{ node.name }} - 任务管理</span>
            </div>
            <div class="tm-status" data-ai-id="ai-taskmanager-status">
              <span v-if="hasPendingTasks" class="badge pending" title="任务修改尚未下发节点（主机离线或节点代理不支持热更新），已保存在本地并会自动重试">⏳ 待同步修改</span>
              <span v-if="isOffline" class="badge inactive">📴 离线 · 本地缓存</span>
              <span v-else-if="taskStatus?.cron?.active" class="badge active">⚡ 定时器运行中</span>
              <span v-else-if="taskStatus" class="badge inactive">⏸️ 定时器已停止</span>
              <span v-else class="badge inactive">❔ 运行状态未知</span>
            </div>
            <button class="close-btn" data-ai-id="ai-taskmanager-close" @click="close">✕</button>
          </div>

          <div class="tm-tabs">
            <button 
              class="tab-btn" 
              :class="{ active: activeTab === 'onetime' }"
              @click="activeTab = 'onetime'"
            >
              🚀 启动任务 ({{ onetimeTasks.length }})
            </button>
            <button 
              class="tab-btn" 
              :class="{ active: activeTab === 'cron' }"
              @click="activeTab = 'cron'"
            >
              ⏰ 定时任务 ({{ Object.keys(cronTasks).length }})
            </button>
            <span class="spacer"></span>
            <button class="refresh-btn" @click="refresh" :disabled="loading">🔄</button>
          </div>

          <div class="tm-content">
            <div v-if="loading" class="loading">加载中...</div>

            <template v-else>
              <!-- 🔌 离线/加载失败提示：任务列表已按本地缓存渲染，日志与运行状态需主机在线 -->
              <div v-if="isOffline" class="offline-banner">
                <span>📴 主机离线，当前显示本地缓存的任务列表；执行日志与运行状态将在主机上线后获取</span>
                <button class="btn small" @click="refresh">🔌 重试连接</button>
              </div>
              <div v-else-if="loadError" class="offline-banner">
                <span>⚠️ {{ loadError }}</span>
                <button class="btn small" @click="refresh">🔄 重试</button>
              </div>

              <div v-if="activeTab === 'onetime'" class="tab-pane">
              <div class="section">
                <div class="section-header">
                  <h3>任务列表 ({{ onetimeTasks.length }} 条)</h3>
                  <div class="actions">
                    <button class="btn small primary" @click="startAddOnetime">➕ 新增</button>
                    <button class="btn small" data-ai-id="ai-taskmanager-run" @click="triggerOnetime">▶️ 立即执行</button>
                  </div>
                </div>

                <!-- 新增：一条任务 = 一段完整（可多行）脚本，整段作为一个命令提交执行 -->
                <div v-if="addingOnetime" class="task-add-card">
                  <div class="task-add-title">➕ 新增启动任务</div>
                  <AutoGrowTextarea
                    data-ai-id="ai-taskmanager-onetime-add"
                    v-model="newOnetimeCmd"
                    :rows="6"
                    :max-height="420"
                    textarea-class="task-editor"
                    placeholder="命令 / 脚本（支持多行，整段作为一个命令提交执行）"
                  />
                  <div class="task-card-actions">
                    <button class="btn small primary" data-ai-id="ai-taskmanager-onetime-add-btn" @click="saveAddOnetime">💾 添加</button>
                    <button class="btn small" @click="cancelAddOnetime">取消</button>
                  </div>
                </div>

                <div class="task-list">
                  <div v-if="onetimeTasks.length === 0" class="empty">暂无启动任务</div>
                  <div v-for="(cmd, idx) in onetimeTasks" :key="idx" class="task-item">
                    <div class="task-item-main">
                      <span class="task-index">#{{ idx + 1 }}</span>
                      <TaskScriptPreview :text="cmd" />
                      <div class="task-item-actions">
                        <button class="btn-icon" title="编辑" @click="startEditOnetime(idx)">✏️</button>
                        <button class="btn-icon" title="删除" @click="removeOnetime(idx)">🗑️</button>
                      </div>
                    </div>
                    <!-- 行内编辑：与全局任务中心同一套语义，多行脚本原样保存，不按行拆分 -->
                    <div v-if="editingOnetime === idx" class="task-edit-card">
                      <AutoGrowTextarea
                        data-ai-id="ai-taskmanager-onetime-edit"
                        v-model="onetimeDraft"
                        :rows="6"
                        :max-height="420"
                        textarea-class="task-editor"
                        placeholder="命令 / 脚本（支持多行，整段作为一个命令提交执行）"
                      />
                      <div class="task-card-actions">
                        <button class="btn small primary" data-ai-id="ai-taskmanager-onetime-save" @click="saveEditOnetime(idx)">💾 保存</button>
                        <button class="btn small" @click="cancelEditOnetime">取消</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div class="section">
                <div class="section-header">
                  <h3>执行日志 (最近 {{ onetimeLogs.length }} 条)</h3>
                  <button class="btn small" @click="clearLogs('onetime')">🗑️ 清空</button>
                </div>
                <div class="log-list">
                  <div v-if="onetimeLogs.length === 0" class="empty">暂无日志</div>
                  <div v-for="(log, idx) in onetimeLogs" :key="idx" class="log-item" :class="{ failed: log.exitcode !== 0 }">
                    <div class="log-header">
                      <span class="log-time">{{ formatTimestamp(log.ts) }}</span>
                      <span class="log-exitcode">退出码: {{ log.exitcode }}</span>
                    </div>
                    <div class="log-cmd">{{ log.cmd }}</div>
                    
                    <pre v-if="log.output" class="log-output">{{ expandedOnetimeLogs[idx] ? log.output : truncate(log.output, 200) }}</pre>
                    <div v-if="log.output && log.output.length > 200" class="log-toggle" @click="toggleOnetimeLog(idx)">
                      {{ expandedOnetimeLogs[idx] ? '🔼 收起全文' : '🔽 展开全文' }}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div v-else class="tab-pane">
              <div class="section">
                <div class="section-header">
                  <h3>Cron 任务列表 ({{ Object.keys(cronTasks).length }} 条)</h3>
                </div>
                <div class="cron-list">
                  <div v-if="Object.keys(cronTasks).length === 0" class="empty">暂无定时任务</div>
                  <div v-for="(cmd, expr) in cronTasks" :key="expr" class="cron-item">
                    <div class="task-item-main">
                      <span class="cron-expr">{{ expr }}</span>
                      <TaskScriptPreview :text="cmd" />
                      <div class="task-item-actions">
                        <button class="btn-icon" title="编辑" @click="startEditCronTask(expr)">✏️</button>
                        <button class="btn-icon danger" title="删除" @click="removeCronTask(expr)">🗑️</button>
                      </div>
                    </div>
                    <!-- 行内编辑：表达式可改，脚本多行原样保存 -->
                    <div v-if="editingCronExpr === expr" class="task-edit-card">
                      <div class="cron-edit-row">
                        <label class="editor-label">Cron 表达式:</label>
                        <select v-model="cronDraftPreset" class="cron-preset-select" data-ai-id="ai-taskmanager-cron-edit-preset" title="选择常用频率预设，或选「自定义」后手动输入">
                          <option v-for="p in CRON_PRESETS" :key="p.expr" :value="p.expr">{{ p.label }}（{{ p.expr }}）</option>
                          <option :value="CRON_PRESET_CUSTOM">自定义…</option>
                        </select>
                        <input v-model="cronDraftExpr" data-ai-id="ai-taskmanager-cron-edit-expr" class="cron-expr-edit" placeholder="分 时 日 月 周，如 */5 * * * *" />
                      </div>
                      <AutoGrowTextarea
                        data-ai-id="ai-taskmanager-cron-edit"
                        v-model="cronDraftCmd"
                        :rows="6"
                        :max-height="420"
                        textarea-class="task-editor"
                        placeholder="命令 / 脚本（支持多行）"
                      />
                      <div class="task-card-actions">
                        <button class="btn small primary" data-ai-id="ai-taskmanager-cron-save" @click="saveEditCronTask">💾 保存</button>
                        <button class="btn small" @click="cancelEditCronTask">取消</button>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- 新增：表达式 + 一段可多行脚本 -->
                <div class="cron-add">
                  <div class="task-add-title">➕ 新增定时任务</div>
                  <div class="cron-add-row">
                    <select v-model="cronInputPreset" class="cron-preset-select" data-ai-id="ai-taskmanager-cron-preset" title="选择常用频率预设，或选「自定义」后手动输入">
                      <option v-for="p in CRON_PRESETS" :key="p.expr" :value="p.expr">{{ p.label }}（{{ p.expr }}）</option>
                      <option :value="CRON_PRESET_CUSTOM">自定义…</option>
                    </select>
                    <input v-model="cronInputExpr" data-ai-id="ai-taskmanager-cron-expr-input" placeholder="分 时 日 月 周，如 */5 * * * *" />
                  </div>
                  <AutoGrowTextarea
                    data-ai-id="ai-taskmanager-cron-add"
                    v-model="cronInputCmd"
                    :rows="2"
                    :max-height="200"
                    textarea-class="cron-cmd-input"
                    placeholder="命令 / 脚本（支持多行）"
                  />
                  <div class="task-card-actions">
                    <button class="btn small primary" data-ai-id="ai-taskmanager-cron-add-btn" @click="addCronTask">💾 添加</button>
                  </div>
                </div>
              </div>

              <div class="section">
                <div class="section-header">
                  <h3>执行日志 (最近 {{ cronLogs.length }} 条)</h3>
                  <button class="btn small" @click="clearLogs('cron')">🗑️ 清空</button>
                </div>
                <div class="log-list">
                  <div v-if="cronLogs.length === 0" class="empty">暂无日志</div>
                  <div v-for="(log, idx) in cronLogs" :key="idx" class="log-item" :class="{ failed: log.exitcode !== 0 }">
                    <div class="log-header">
                      <span class="log-time">{{ formatTimestamp(log.ts) }}</span>
                      <span class="log-cron">{{ log.cron }}</span>
                      <span class="log-exitcode">退出码: {{ log.exitcode }}</span>
                    </div>
                    <div class="log-cmd">{{ log.cmd }}</div>
                    
                    <pre v-if="log.output" class="log-output">{{ expandedCronLogs[idx] ? log.output : truncate(log.output, 200) }}</pre>
                    <div v-if="log.output && log.output.length > 200" class="log-toggle" @click="toggleCronLog(idx)">
                      {{ expandedCronLogs[idx] ? '🔼 收起全文' : '🔽 展开全文' }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
            </template>
          </div>

          <div class="tm-footer">
            <span v-if="logSummary">
              启动任务: {{ logSummary.onetime?.total_logged || 0 }}/{{ logSummary.onetime?.max_capacity || 100 }} 条日志
              | 定时任务: {{ logSummary.cron?.total_logged || 0 }}/{{ logSummary.cron?.max_capacity || 100 }} 条日志
            </span>
            <span class="encryption-status" :class="{ encrypted: client?.Encryption && connMode === 'encrypted', plaintext: connMode === 'debug' || connMode === 'plain' }">
              {{ encryptionStatus }}
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 整体模态框 */
.taskmanager-overlay {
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
.taskmanager-modal {
  width: 95%;
  max-width: 1000px;
  height: 85vh;
  background: var(--card);
  border-radius: 20px;
  box-shadow: 0 20px 40px rgba(0,0,0,0.2);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--text);
}
.tm-header {
  display: flex;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
}
.tm-title {
  font-size: 1.2rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}
.tm-status {
  margin-left: 20px;
}
.badge {
  padding: 4px 10px;
  border-radius: 20px;
  font-size: 0.8rem;
  font-weight: 500;
}
.badge.active {
  background: var(--chip-online-bg);
  color: var(--chip-online-text);
}
.badge.inactive {
  background: var(--surface-2);
  color: var(--muted);
}
/* 🔁 待同步修改徽章：离线期间收下的任务改动尚待推送主机 */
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
.tm-tabs {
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
.tm-content {
  flex: 1;
  overflow-y: auto;
  padding: 20px;
}
.tab-pane {
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.section {
  background: var(--surface-2);
  border-radius: 12px;
  padding: 16px;
  border: 1px solid var(--border);
}
.section-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.section-header h3 {
  font-size: 1rem;
  font-weight: 600;
}
.actions {
  display: flex;
  gap: 8px;
}
.btn.small {
  padding: 4px 12px;
  font-size: 0.8rem;
}
.task-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
/* 一条任务 = 一段完整（可多行）脚本：行内是「序号 + 折叠预览 + 操作」 */
.task-item {
  background: var(--btn-bg);
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  /* 📱 长命令不撑破容器 */
  overflow-wrap: anywhere;
  word-break: break-all;
}
.task-item-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.task-index {
  flex-shrink: 0;
  font-size: 0.74rem;
  color: var(--muted);
  font-family: monospace;
  padding-top: 2px;
  min-width: 22px;
}
.task-item-actions {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
  margin-left: auto;
}
.task-item-actions .btn-icon {
  margin-left: 0;
}
/* 新增卡片 / 行内编辑卡片 */
.task-add-card,
.task-edit-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
}
.task-edit-card {
  margin: 8px 0 0;
  background: var(--btn-bg);
}
.task-add-title {
  font-weight: 600;
  font-size: 0.84rem;
}
.task-card-actions {
  display: flex;
  gap: 8px;
}
.task-editor {
  width: 100%;
  padding: 12px;
  font-family: monospace;
  font-size: 0.85rem;
  line-height: 1.5;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  resize: vertical;
  background: var(--btn-bg);
  color: var(--text);
  box-sizing: border-box;
  outline: none;
}
.task-editor:focus {
  border-color: var(--primary);
}
.cron-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cron-item {
  background: var(--btn-bg);
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  overflow-wrap: anywhere;
}
.cron-expr {
  font-family: monospace;
  font-weight: 600;
  flex-shrink: 0;
  min-width: 96px;
  padding-top: 2px;
  /* 📱 长 cron 表达式可收缩换行，不撑破容器 */
  overflow-wrap: anywhere;
}
.cron-edit-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cron-expr-edit {
  flex: 1 1 180px;
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text);
  font-family: monospace;
  font-size: 0.85rem;
  outline: none;
  box-sizing: border-box;
}
.cron-expr-edit:focus {
  border-color: var(--primary);
}
/* 新增区：表达式一行、脚本框独立一块（多行脚本不再挤在单行 input 里） */
.cron-add {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  padding: 10px 12px;
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
}
.cron-add input {
  padding: 8px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--btn-bg);
  color: var(--text);
  font-family: monospace;
  font-size: 0.85rem;
  outline: none;
  box-sizing: border-box;
}
.cron-add input:focus {
  border-color: var(--primary);
}
.cron-add-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cron-add-row input {
  flex: 1 1 180px;
  min-width: 0;
}
/* Cron 预设列表框：与表达式输入框同高并排，窄屏自动换行（与全局任务中心一致） */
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
.cron-add .cron-cmd-input {
  padding: 8px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--btn-bg);
  color: var(--text);
  font-family: monospace;
  font-size: 0.85rem;
  line-height: 1.5;
  resize: vertical;
  box-sizing: border-box;
  outline: none;
}
.cron-add .cron-cmd-input:focus {
  border-color: var(--primary);
}
.btn-icon {
  margin-left: auto;
  background: none;
  border: none;
  color: var(--danger);
  cursor: pointer;
}
.log-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 300px;
  overflow-y: auto;
}
.log-item {
  background: var(--btn-bg);
  padding: 12px;
  border-radius: 8px;
  border-left: 4px solid var(--success);
  font-size: 0.85rem;
}
.log-item.failed {
  border-left-color: var(--danger);
}
.log-header {
  display: flex;
  gap: 16px;
  margin-bottom: 4px;
  color: var(--muted);
}
.log-cmd {
  font-family: monospace;
  margin-bottom: 6px;
  /* 📱 长命令不撑破容器 */
  overflow-wrap: anywhere;
  word-break: break-all;
}
.log-output {
  background: var(--surface-3);
  padding: 8px;
  border-radius: 6px;
  white-space: pre-wrap;
  word-break: break-all;
  font-family: monospace;
  margin: 0;
  color: var(--text-soft);
}

/* 💡 新增：日志收起/展开控制按钮样式 */
.log-toggle {
  text-align: right;
  font-size: 0.75rem;
  color: var(--primary);
  cursor: pointer;
  margin-top: 6px;
  user-select: none;
  font-weight: 500;
}
.log-toggle:hover {
  color: var(--primary-hover);
  text-decoration: underline;
}

.empty {
  text-align: center;
  color: var(--muted);
  padding: 20px;
}
.tm-footer {
  padding: 8px 20px;
  border-top: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.8rem;
  color: var(--muted);
  display: flex;
  justify-content: space-between;
  /* 📱 长文本不撑破底栏 */
  flex-wrap: wrap;
  gap: 4px 12px;
}
/* 📱 窄屏：任务行操作按钮不与序号/预览抢宽度 */
@media (max-width: 480px) {
  .task-item-main {
    flex-wrap: wrap;
  }
  .task-item-actions {
    margin-left: auto;
  }
}
.loading {
  text-align: center;
  padding: 40px;
}
/* 🔌 离线/加载失败横幅：任务列表为本地缓存时的明确提示 */
.offline-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 16px 8px;
  padding: 10px 14px;
  background: rgba(234, 179, 8, 0.12);
  border: 1px solid rgba(234, 179, 8, 0.35);
  border-radius: 10px;
  font-size: 13px;
  color: var(--text);
}
.modal-enter-active, .modal-leave-active { transition: opacity 0.2s; }
.modal-enter-from, .modal-leave-to { opacity: 0; }

.btn-icon {
  background: none;
  border: none;
  cursor: pointer;
  font-size: 0.9rem;
  padding: 4px 6px;
  border-radius: 4px;
  color: var(--muted);
}
.btn-icon:hover {
  background: var(--surface-3);
  color: var(--text);
}

.encryption-status {
  margin-left: auto;
  font-weight: 500;
}
.encryption-status.encrypted {
  color: var(--success);
}
.encryption-status.plaintext {
  color: #d29922;
  font-weight: bold;
}
</style>