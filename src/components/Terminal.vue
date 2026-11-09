<!-- src/components/Terminal.vue -->
<script setup lang="ts">
import { ref, computed, reactive, nextTick, onMounted, watch, onUnmounted } from 'vue'
import { AgentClient, createClientForNode } from '../lib/agent-client'
// 📱 软键盘检测：iOS 键盘弹出不缩小布局视口，需要按 visualViewport 收缩弹窗高度
import { useKeyboardInset } from '../composables/useViewport'
import TerminalCmdLibrary from './TerminalCmdLibrary.vue'
import { useToast } from '../composables/useToast'
import type { AgentNode } from '../types'

interface OutputLine {
  type: 'command' | 'result' | 'error' | 'info' | 'warn'
  content: string
  timestamp?: number
}

/** 🪟 多窗口页签：一个页签 = 一个节点的独立会话（会话矩阵按 nodeId 隔离，天然支持多开） */
interface TermTab {
  id: string
  node: AgentNode
}

/** 📢 汇总虚拟页签的固定 id：聚合广播模式下各节点的执行结果 */
const BATCH_TAB_ID = '__batch__'
/** 单条命令执行超时（与 createClientForNode 的 timeout 对齐） */
const EXEC_TIMEOUT_MS = 30000

// ==================== 🔒 独立会话状态矩阵（按节点 ID 隔离） ====================
const clientMap = new Map<string, AgentClient | null>()
const historyMap = new Map<string, OutputLine[]>()
// 💡 按节点隔离的“命令历史”（仅存命令，不存输出），供 ↑/↓ 翻阅
const commandHistoryMap = new Map<string, string[]>()

// 🪟 多窗口状态：页签列表 + 当前激活页签
const tabs = ref<TermTab[]>([])
const activeTabId = ref<string>('')
// 🔔 非激活页签产生新输出（result/error/warn）时的未读标记，切到该页签时清除
const unreadSet = reactive(new Set<string>())
// ⏳ 按节点隔离的执行中状态：nodeId → 超时截止时间戳（配合 1s 心跳 tick 渲染剩余秒数）
const busyMap = reactive(new Map<string, number>())
const nowTick = ref(Date.now())
let busyTimer: ReturnType<typeof setInterval> | null = null

// 视图层激活状态绑定（仅对准当前 UI 选中的页签）
const client = ref<AgentClient | null>(null)
const outputLines = ref<OutputLine[]>([])

const inputCommand = ref('')
const outputContainer = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)
// 📚 自定义命令库抽屉（与全功能终端共用同一份命令库数据）
const showCmdLib = ref(false)
// 💡 历史翻阅游标。-1 表示位于“新输入”位置（未翻阅）
const historyIndex = ref<number>(-1)

// 🪟 节点选择器（添加窗口）：搜索 + 点击加窗
const showNodePicker = ref(false)
const pickerQuery = ref('')
const pickerSearchRef = ref<HTMLInputElement | null>(null)
const tabbarRef = ref<HTMLElement | null>(null)
const pickerTop = ref(0)
// 浮层挂弹窗根节点展开：top 锚在页签栏底缘之下，maxHeight 压到输入区上方（92px ≈ 输入行+页脚）
const pickerStyle = computed(() => ({
  top: `${pickerTop.value}px`,
  maxHeight: `calc(100% - ${pickerTop.value + 92}px)`,
}))
// 📢 广播模式：开启后回车把同一命令并发发往全部已打开窗口
const batchMode = ref(false)

const { showToast } = useToast()

const props = defineProps<{
  node: AgentNode
  visible: boolean
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
  /** 🪟 全量节点列表（节点选择器数据源），由 App.vue 传入 */
  allNodes?: AgentNode[]
}>()

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void
  (e: 'close'): void
}>()

// ==================== 🪟 多窗口视图计算 ====================
const activeTab = computed(() => tabs.value.find(t => t.id === activeTabId.value) || null)
const activeNode = computed<AgentNode>(() => activeTab.value?.node || props.node)
const isBatchView = computed(() => activeTabId.value === BATCH_TAB_ID)
const anyBusy = computed(() => busyMap.size > 0)
const activeBusy = computed(() => busyMap.has(activeTabId.value))
// 广播模式＝任一窗口在执行即锁输入（命令面向全体）；单窗模式＝只锁当前页签，其余窗口可继续操作
const inputDisabled = computed(() => (batchMode.value ? anyBusy.value : activeBusy.value))

const promptLabel = computed(() => {
  if (batchMode.value) return `广播(${tabs.value.length})>`
  if (isBatchView.value) return '汇总>'
  return `${activeNode.value?.name || ''}>`
})

const inputPlaceholder = computed(() => {
  if (batchMode.value) return `同一命令将发往全部 ${tabs.value.length} 个窗口...`
  if (isBatchView.value) return '汇总页只读：切到节点页签，或开启 📢 广播后执行'
  return '输入命令...'
})

const footerHint = computed(() =>
  batchMode.value
    ? `📢 广播模式：回车＝向全部 ${tabs.value.length} 个窗口并发执行同一命令 · 单窗口超时 30 秒`
    : '回车执行 · ↑/↓ 翻阅本节点历史命令 · 不支持交互式程序 (如 nano) · 超时 30 秒'
)

// 节点选择器候选：全量节点剔除已打开窗口，再按搜索词过滤（名称/域名）
const availableNodes = computed(() => {
  const all = props.allNodes || []
  const q = pickerQuery.value.trim().toLowerCase()
  return all
    .filter(n => n.id && !tabs.value.some(t => t.id === n.id))
    .filter(n => !q
      || (n.name || '').toLowerCase().includes(q)
      || (n.domain || '').toLowerCase().includes(q))
})

/**
 * 💡 会话日志追加器：严格基于节点 ID 追加到对应页签的专属历史
 * 刚性隔离物理数组引用，杜绝 A 节点的输出飘到 B 节点屏幕上；
 * 非当前页签产生实质输出（result/error/warn）时打未读标记
 */
function addNodeLine(nodeId: string, type: OutputLine['type'], content: string) {
  if (!nodeId) return
  if (!historyMap.has(nodeId)) historyMap.set(nodeId, [])

  const lines = historyMap.get(nodeId)!
  lines.push({ type, content, timestamp: Date.now() })

  // 联动刷新：只有当被追加的正是当前屏幕上的页签时，才同步推给 ref 渲染
  if (nodeId === activeTabId.value) {
    // 通过 [...lines] 产生全新数组指针，强行逼迫 Vue 立即全量刷新终端屏幕
    outputLines.value = [...lines]
    scrollToBottom()
  } else if (type === 'result' || type === 'error' || type === 'warn') {
    unreadSet.add(nodeId)
  }
}

/** 页签历史初始化抬头：使用该页签自己的节点名/域名，而非 props.node */
function ensureHistory(node: AgentNode) {
  if (!node?.id || historyMap.has(node.id)) return
  historyMap.set(node.id, [
    { type: 'info', content: `已连接到 ${node.name} (${node.domain})` },
    { type: 'info', content: '输入命令后按回车执行，仅支持非交互式命令。' },
    { type: 'info', content: '' }
  ])
}

/** 📢 汇总页签历史初始化 */
function ensureBatchHistory() {
  if (historyMap.has(BATCH_TAB_ID)) return
  historyMap.set(BATCH_TAB_ID, [
    { type: 'info', content: '📢 批量执行汇总：开启输入区「📢 广播」后，同一命令会并发发往全部已打开窗口。' },
    { type: 'info', content: '各节点结果按完成顺序回贴于此；切到对应节点页签可查看完整输出与命令历史。' },
    { type: 'info', content: '' }
  ])
}

/**
 * 💡 异步隔离型独立会话建立引擎
 * 捕获调用那一瞬间的 targetNode 闭包，运行时完全脱离对外部易变 ref 的依赖
 */
async function initTerminalClient(targetNode: AgentNode) {
  const targetNodeId = targetNode.id

  // 析构清理：若该节点之前存在旧客户端，执行销毁并从矩阵中重置
  if (clientMap.has(targetNodeId)) {
    clientMap.get(targetNodeId)?.destroy?.()
    clientMap.set(targetNodeId, null)
  }

  if (!targetNode.ecdsaPrivateKey && !props.globalConfig?.ecdsaPrivateKey) {
    addNodeLine(targetNodeId, 'error', '[初始化失败] 未配置 ECDSA 私钥，请在全局设置或节点高级设置中填写')
    return
  }

  const newClient = createClientForNode(targetNode, props.globalConfig, { timeout: EXEC_TIMEOUT_MS })

  // 🔀 零预备请求策略：不再预热 /api/baseinfo 握手 —— 会话新鲜（工厂按 lastConnected 预热/
  //    共享会话归档命中）时首条命令直达；缺会话/过期无法解密时 AgentClient 内部单飞补握手
  //    并重试一次，调用方无感；真实离线/密钥错误随首条命令以明确报错呈现（原 session_key
  //    门禁与模式位判定随首个响应的 x-encrypted 头内联完成，不再提前阻断）。
  // 认证通过，将新实例稳稳送入该节点的专属会话槽位
  clientMap.set(targetNodeId, newClient)

  addNodeLine(targetNodeId, 'info', '✅ 会话就绪（按需握手：首次请求缺会话时自动补建）')
}

/** 🪟 确保某节点的窗口存在（不存在则新建页签并惰性建会话），默认创建后立即激活 */
function ensureTab(node: AgentNode, activate = true) {
  if (!node?.id) return
  let tab = tabs.value.find(t => t.id === node.id)
  if (!tab) {
    tab = { id: node.id, node }
    tabs.value.push(tab)
    ensureHistory(node)
  } else {
    // 页签已存在时刷新节点快照（名称/域名/隧道地址可能已更新）
    tab.node = node
  }
  if (!clientMap.get(node.id)) initTerminalClient(node)
  if (activate) activateTab(node.id)
}

/** 🔄 切换页签：加载目标节点的历史画面与会话实例 */
function activateTab(id: string) {
  activeTabId.value = id
  if (id === BATCH_TAB_ID) {
    ensureBatchHistory()
  } else {
    const tab = tabs.value.find(t => t.id === id)
    if (tab) ensureHistory(tab.node)
  }
  outputLines.value = [...(historyMap.get(id) || [])]
  client.value = id === BATCH_TAB_ID ? null : (clientMap.get(id) || null)
  // 切换页签时硬性归零历史翻阅游标，避免跨页签串味
  historyIndex.value = -1
  unreadSet.delete(id)
  showNodePicker.value = false
  nextTick(() => inputRef.value?.focus())
  scrollToBottom()
}

/** 🪟 关闭单个窗口：销毁该节点会话实例；关到最后一个窗口时整体收摊 */
function closeTab(id: string) {
  const idx = tabs.value.findIndex(t => t.id === id)
  if (idx === -1) return
  clientMap.get(id)?.destroy?.()
  clientMap.delete(id)
  tabs.value.splice(idx, 1)
  unreadSet.delete(id)
  busyMap.delete(id)

  if (activeTabId.value === id) {
    const next = tabs.value[Math.min(idx, tabs.value.length - 1)]
    if (next) activateTab(next.id)
    else close()
  }
}

// ==================== ⏳ 执行中状态（按节点） ====================
function markBusy(nodeId: string) {
  busyMap.set(nodeId, Date.now() + EXEC_TIMEOUT_MS)
  nowTick.value = Date.now()
  if (!busyTimer) busyTimer = setInterval(() => { nowTick.value = Date.now() }, 1000)
}

function clearBusy(nodeId: string) {
  busyMap.delete(nodeId)
  if (busyMap.size === 0 && busyTimer) {
    clearInterval(busyTimer)
    busyTimer = null
  }
}

function remainingOf(nodeId: string): number {
  const deadline = busyMap.get(nodeId)
  if (!deadline) return 0
  return Math.max(0, Math.ceil((deadline - nowTick.value) / 1000))
}

async function scrollToBottom() {
  await nextTick()
  if (outputContainer.value) outputContainer.value.scrollTop = outputContainer.value.scrollHeight
}

// ==================== 📢 命令执行入口 ====================
function executeCommand(cmd: string) {
  if (batchMode.value) {
    const targets = tabs.value.slice()
    if (!targets.length) return
    ensureBatchHistory()
    addNodeLine(BATCH_TAB_ID, 'command', `──── 📢 广播执行: ${cmd} · ${targets.length} 个窗口 ────`)
    targets.forEach(t => runOnNode(t, cmd, true))
  } else {
    const tab = activeTab.value
    if (!tab) return
    if (tab.id === BATCH_TAB_ID) {
      showToast('汇总页只读：切到节点页签执行，或开启 📢 广播向全部窗口发送', 'info')
      return
    }
    runOnNode(tab, cmd, false)
  }
  inputCommand.value = ''
  historyIndex.value = -1
  nextTick(() => inputRef.value?.focus())
}

/** 广播结果的汇总回贴：── 节点名 ── 分隔行 + 结果行（按完成顺序） */
function appendBatchResult(nodeName: string, type: OutputLine['type'], content: string) {
  ensureBatchHistory()
  addNodeLine(BATCH_TAB_ID, 'info', `── ${nodeName} ──`)
  addNodeLine(BATCH_TAB_ID, type, content)
}

/**
 * 💡 单窗口命令执行：捕获调用瞬间的 tab 闭包，多窗口/广播并发互不串扰
 */
async function runOnNode(tab: TermTab, cmd: string, inBatch: boolean) {
  const nodeId = tab.id

  if (busyMap.has(nodeId)) {
    addNodeLine(nodeId, 'warn', '[跳过] 上一条命令仍在执行中')
    if (inBatch) appendBatchResult(tab.node.name, 'warn', '[跳过] 上一条命令仍在执行中')
    return
  }

  // 刚性提取当前映射矩阵中的专属实例进行发射，绝不使用错位残留的实例
  const activeClient = clientMap.get(nodeId)
  if (!activeClient) {
    const msg = '[拦截] 密码学管道未就绪，请等待握手成功或重新打开终端'
    addNodeLine(nodeId, 'error', msg)
    if (inBatch) appendBatchResult(tab.node.name, 'error', '会话未就绪（密码学管道未建立）')
    return
  }

  addNodeLine(nodeId, 'command', `${tab.node.name}> ${cmd}`)
  markBusy(nodeId)

  // 将本次命令写入该节点的命令历史（与节点 ID 隔离）
  // 仅在末尾已存在不同命令时才追加，避免连续重复命令堆叠
  const cmdHist = commandHistoryMap.get(nodeId) || []
  if (cmdHist[cmdHist.length - 1] !== cmd) cmdHist.push(cmd)
  commandHistoryMap.set(nodeId, cmdHist)

  try {
    const response = await activeClient.exec(cmd) as any

    // 硬拦截并提示 401、500 等由网关、中间件或后端抛出的非标准执行异常结构体
    if (response && (response.error || response.status === 'error')) {
      const systemError = response.error || response.message || '未知系统级别异常'
      addNodeLine(nodeId, 'error', `[服务器响应异常] ${systemError}`)
      if (inBatch) appendBatchResult(tab.node.name, 'error', systemError)
      return
    }

    // 正常命令回显流
    if (response.result) {
      addNodeLine(nodeId, 'result', response.result)
      if (inBatch) appendBatchResult(tab.node.name, 'result', response.result)
    }

    const exitCode = response.exitcode !== undefined ? response.exitcode : 0
    if (exitCode !== 0) {
      addNodeLine(nodeId, 'error', `[命令退出码: ${exitCode}]`)
      if (inBatch) appendBatchResult(tab.node.name, response.result ? 'warn' : 'error', `命令退出码 ${exitCode}`)
    }

    if (response.timeout) {
      addNodeLine(nodeId, 'error', '[命令执行超时]')
      if (inBatch) appendBatchResult(tab.node.name, 'error', '命令执行超时')
    }
  } catch (err: any) {
    const isTimeout = err.name === 'AbortError' ||
                      err.message?.toLowerCase().includes('timeout') ||
                      err.message?.toLowerCase().includes('abort')
    if (isTimeout) {
      addNodeLine(nodeId, 'error', '[错误] 命令执行超时（30秒）')
      if (inBatch) appendBatchResult(tab.node.name, 'error', '命令执行超时（30 秒）')
    } else {
      const msg = err.message || '无法建立与远程探针的通信'
      addNodeLine(nodeId, 'error', `[网络物理断开] ${msg}`)
      if (inBatch) appendBatchResult(tab.node.name, 'error', msg)
    }
  } finally {
    clearBusy(nodeId)
    if (activeTabId.value === nodeId) {
      await nextTick()
      inputRef.value?.focus()
    }
  }
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    if (inputDisabled.value) return
    const cmd = inputCommand.value.trim()
    if (cmd) executeCommand(cmd)
    return
  }

  // ↑/↓ 翻阅当前页签的命令历史
  if (inputDisabled.value) return
  const nodeId = activeTabId.value
  const hist = commandHistoryMap.get(nodeId) || []

  if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (hist.length === 0) return
    // -1（新输入位）时从最后一条开始；否则上移一条
    if (historyIndex.value === -1) {
      historyIndex.value = hist.length - 1
    } else if (historyIndex.value > 0) {
      historyIndex.value--
    }
    inputCommand.value = hist[historyIndex.value]
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (hist.length === 0 || historyIndex.value === -1) return
    if (historyIndex.value < hist.length - 1) {
      historyIndex.value++
      inputCommand.value = hist[historyIndex.value]
    } else {
      // 已到最旧一条的再下一条：回到空白“新输入”位
      historyIndex.value = -1
      inputCommand.value = ''
    }
  }
}

// 📚 命令库点击后把命令填入输入行（不自动执行，回车仍由用户决定）。
//    本终端是单行 exec 通道，input[type=text] 会吃掉换行让 "cd /a\nls" 变 "cd /als"，
//    因此含换行的命令明确拒绝，不静默变形。
const insertCommandFromLibrary = (text: string) => {
  if (/[\r\n]/.test(text)) {
    showToast('该命令含换行，单行终端无法输入；请到全功能终端（✨）里使用', 'error')
    return
  }
  inputCommand.value = text
  historyIndex.value = -1
  nextTick(() => inputRef.value?.focus())
}

const toggleCmdLib = () => {
  showCmdLib.value = !showCmdLib.value
}

// 🪟 节点选择器开合：打开时实测页签栏底缘，浮层挂弹窗根节点按该坐标展开
function toggleNodePicker() {
  showNodePicker.value = !showNodePicker.value
  if (showNodePicker.value) {
    const bar = tabbarRef.value
    const modal = bar?.closest('.terminal-modal') as HTMLElement | null
    if (bar && modal) {
      pickerTop.value = Math.round(bar.getBoundingClientRect().bottom - modal.getBoundingClientRect().top) + 4
    }
    pickerQuery.value = ''
    nextTick(() => pickerSearchRef.value?.focus())
  }
}

function addNodeFromPicker(n: AgentNode) {
  ensureTab(n)
  showNodePicker.value = false
}

function close() {
  emit('update:visible', false)
  emit('close')
}

function clearScreen() {
  const id = activeTabId.value
  if (!id) return
  historyMap.set(id, [])
  addNodeLine(id, 'info', '屏幕已清空')
}

// 📱 软键盘弹出时按可视视口收缩弹窗（iOS 键盘不压缩布局视口，输入行会被遮住）
const { active: keyboardActive, visualHeight } = useKeyboardInset()
const modalStyle = computed(() =>
  keyboardActive.value
    ? { height: `${Math.max(visualHeight.value - 24, 240)}px`, maxHeight: 'none' }
    : {}
)
watch(keyboardActive, (active) => {
  if (active) nextTick(() => scrollToBottom())
})

// 🪟 多窗口激活编排：
//  - visible/node 任一变化且可见时，确保 props.node 有对应页签并激活；
//    打开终端后点其他节点的「🖥️ 终端」→ props.node 变化 → 追加为新页签（多窗口）
//  - 窗口刚被重新打开（false→true）时，会话可能已变动：销毁全部旧会话实例，
//    由 ensureTab 按需惰性重建（零预备请求）
watch(
  [() => props.node?.id, () => props.visible],
  ([newId, isVisible], oldValues) => {
    if (!newId || !isVisible) return
    const [, oldIsVisible] = oldValues || []
    const justOpened = isVisible && !oldIsVisible

    if (justOpened && clientMap.size > 0) {
      clientMap.forEach(c => c?.destroy?.())
      clientMap.clear()
    }

    const node = props.node
    if (node?.id) ensureTab(node)

    // 重开场景下其他存量页签的会话实例也被清了，一并惰性重建
    if (justOpened) {
      tabs.value.forEach(t => {
        if (t.id !== node?.id && !clientMap.get(t.id)) initTerminalClient(t.node)
      })
    }

    nextTick(() => inputRef.value?.focus())
  },
  { immediate: true }
)

onMounted(() => {
  if (props.visible && props.node?.id) ensureTab(props.node)
})

onUnmounted(() => {
  if (busyTimer) {
    clearInterval(busyTimer)
    busyTimer = null
  }
  // 💡 销毁全部节点会话客户端（含 Noise WASM 引用）：组件随弹窗 v-if 卸载，
  //    不清理则每打开过一次终端的节点都残留一个加密会话实例
  clientMap.forEach(c => c?.destroy?.())
  clientMap.clear()
})
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="terminal-overlay" @click.self="close">
        <div class="terminal-modal" :style="modalStyle">
          <div class="terminal-header">
            <div class="header-left">
              <span class="terminal-icon">🖥️</span>
              <span class="terminal-title" data-ai-id="ai-terminal-title">{{ activeNode?.name || '终端' }} - 终端</span>
              <span v-if="tabs.length > 1" class="window-count">{{ tabs.length }} 窗口</span>
            </div>
            <div class="header-right">
              <button class="lib-btn-toggle" :class="{ active: showCmdLib }" data-ai-id="ai-terminal-cmdlib-toggle" @click="toggleCmdLib" title="自定义命令库">⚡</button>
              <button class="clear-btn" @click="clearScreen" title="清屏">🗑️</button>
              <button class="close-btn" data-ai-id="ai-terminal-close" @click="close" title="关闭">✕</button>
            </div>
          </div>
          <!-- 🪟 多窗口页签栏：每页签一个节点会话，末尾为 📢 汇总虚拟页签与添加窗口按钮 -->
          <div class="terminal-tabbar" ref="tabbarRef" data-ai-id="ai-terminal-tabs">
            <div
              v-for="(tab, i) in tabs"
              :key="tab.id"
              class="tab-chip"
              :class="{ active: tab.id === activeTabId, unread: unreadSet.has(tab.id), busy: busyMap.has(tab.id) }"
              data-ai-id="ai-terminal-tab"
              :data-ai-item="String(i)"
              :data-ai-label="tab.node.name"
              @click="activateTab(tab.id)"
            >
              <span v-if="unreadSet.has(tab.id)" class="tab-unread-dot"></span>
              <span class="tab-name">{{ tab.node.name }}</span>
              <span v-if="busyMap.has(tab.id)" class="tab-busy-ico">⏳</span>
              <button class="tab-close" data-ai-id="ai-terminal-tab-close" title="关闭此窗口" @click.stop="closeTab(tab.id)">✕</button>
            </div>
            <div
              class="tab-chip tab-chip-summary"
              :class="{ active: isBatchView, unread: unreadSet.has(BATCH_TAB_ID) }"
              data-ai-id="ai-terminal-tab-summary"
              data-ai-label="批量执行汇总"
              title="广播模式下各节点执行结果的汇总视图"
              @click="activateTab(BATCH_TAB_ID)"
            >
              <span v-if="unreadSet.has(BATCH_TAB_ID)" class="tab-unread-dot"></span>
              📢 汇总
            </div>
            <button class="tab-add" data-ai-id="ai-terminal-tab-add" title="添加节点窗口" @click.stop="toggleNodePicker">＋</button>
          </div>
          <div class="terminal-main">
            <div class="terminal-output" data-ai-id="ai-terminal-output" ref="outputContainer">
              <div v-for="(line, idx) in outputLines" :key="idx" class="output-line">
                <span v-if="line.type === 'command'" class="command-line">{{ line.content }}</span>
                <pre v-else-if="line.type === 'result'" class="result-line">{{ line.content }}</pre>
                <span v-else-if="line.type === 'error'" class="error-line">{{ line.content }}</span>
                <span v-else-if="line.type === 'warn'" class="warn-line">{{ line.content }}</span>
                <span v-else class="info-line">{{ line.content }}</span>
              </div>
              <div v-if="activeBusy && activeTabId !== BATCH_TAB_ID" class="executing-indicator">
                <span class="spinner"></span> 执行中 (剩余 {{ remainingOf(activeTabId) }} 秒)...
              </div>
              <div v-if="isBatchView && anyBusy" class="executing-indicator">
                <span class="spinner"></span> 广播执行中（{{ busyMap.size }} 个窗口未完成）...
              </div>
            </div>
            <!-- 📚 自定义命令库（右侧抽屉，移动端为底部抽屉） -->
            <TerminalCmdLibrary
              :visible="showCmdLib"
              theme="dark"
              @close="showCmdLib = false"
              @insert="insertCommandFromLibrary"
            />
          </div>
          <div class="terminal-input-area" :class="{ 'batch-on': batchMode }">
            <button
              class="batch-toggle"
              :class="{ active: batchMode }"
              data-ai-id="ai-terminal-batch-toggle"
              :title="batchMode ? '广播模式已开启：命令将发往全部窗口（点击关闭）' : '开启广播：同一命令并发发往全部窗口'"
              @click="batchMode = !batchMode"
            >📢<span class="batch-text">广播</span></button>
            <span class="prompt">{{ promptLabel }}</span>
            <input
              ref="inputRef"
              v-model="inputCommand"
              type="text"
              class="command-input"
              :disabled="inputDisabled"
              @keydown="handleKeydown"
              :placeholder="inputPlaceholder"
              autofocus
            />
          </div>
          <div class="terminal-footer">
            <span class="hint">{{ footerHint }}</span>
          </div>
          <!-- 🪟 节点选择器浮层：挂在弹窗根节点、锚在页签栏下方完整展开。
               不能放进页签栏——其 overflow-x:auto 会把绝对定位子元素裁进约 40px 高的条内 -->
          <template v-if="showNodePicker">
            <div class="picker-backdrop" @click="showNodePicker = false"></div>
            <div class="node-picker" data-ai-id="ai-terminal-node-picker" :style="pickerStyle">
              <input
                ref="pickerSearchRef"
                v-model="pickerQuery"
                type="text"
                class="picker-search"
                data-ai-id="ai-terminal-node-picker-search"
                placeholder="搜索节点名 / 域名..."
              />
              <div class="picker-list">
                <button
                  v-for="(n, i) in availableNodes"
                  :key="n.id"
                  class="picker-item"
                  data-ai-id="ai-terminal-node-picker-item"
                  :data-ai-item="String(i)"
                  :data-ai-label="`${n.name} (${n.domain})`"
                  @click="addNodeFromPicker(n)"
                >
                  <span class="picker-name">{{ n.name }}</span>
                  <span class="picker-domain">{{ n.domain }}</span>
                </button>
                <div v-if="!availableNodes.length" class="picker-empty">
                  {{ (allNodes || []).length ? '没有匹配的节点，或所有节点均已打开' : '暂无其他节点可添加' }}
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>


<style scoped>
.terminal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--z-modal-base);
  padding: 20px;
}

.terminal-modal {
  position: relative;
  width: 100%;
  max-width: 900px;
  height: 80vh;
  height: 80dvh;
  max-height: 700px;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 16px;
  box-shadow: 0 20px 40px rgba(0, 0, 0, 0.5);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.terminal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  background: #161b22;
  border-bottom: 1px solid #30363d;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.terminal-icon {
  font-size: 1.2rem;
}

.terminal-title {
  font-weight: 600;
  color: #f0f6fc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.window-count {
  flex: 0 0 auto;
  font-size: 0.68rem;
  color: #58a6ff;
  border: 1px solid rgba(88, 166, 255, 0.4);
  padding: 1px 8px;
  border-radius: 999px;
  white-space: nowrap;
}

.header-right {
  display: flex;
  gap: 8px;
}

.clear-btn, .close-btn, .lib-btn-toggle {
  background: transparent;
  border: none;
  color: #8b949e;
  font-size: 1.2rem;
  cursor: pointer;
  width: 32px;
  height: 32px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}

.clear-btn:hover, .close-btn:hover, .lib-btn-toggle:hover {
  background: #30363d;
  color: #f0f6fc;
}

.lib-btn-toggle.active {
  background: #30363d;
  color: #58a6ff;
}

/* 🪟 多窗口页签栏 */
.terminal-tabbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  background: #010409;
  border-bottom: 1px solid #30363d;
  overflow-x: auto;
  scrollbar-width: thin;
  flex: 0 0 auto;
}

.tab-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid #30363d;
  background: #0d1117;
  color: #8b949e;
  font-size: 0.78rem;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.tab-chip:hover {
  border-color: #58a6ff;
  color: #c9d1d9;
}

.tab-chip.active {
  border-color: #58a6ff;
  color: #f0f6fc;
  background: #161b22;
}

.tab-name {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab-unread-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #d29922;
  box-shadow: 0 0 6px rgba(210, 153, 34, 0.8);
}

.tab-busy-ico {
  font-size: 0.7rem;
}

.tab-close {
  background: transparent;
  border: none;
  color: #8b949e;
  width: 16px;
  height: 16px;
  line-height: 1;
  font-size: 0.65rem;
  border-radius: 4px;
  cursor: pointer;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.tab-close:hover {
  background: #f85149;
  color: #fff;
}

.tab-chip-summary {
  border-style: dashed;
  color: #d29922;
}

.tab-chip-summary.active {
  border-color: #d29922;
  color: #f0f6fc;
}

.tab-add {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 1px dashed #4a5568;
  background: transparent;
  color: #8b949e;
  font-size: 1rem;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: border-color 0.15s, color 0.15s;
}

.tab-add:hover {
  border-color: #58a6ff;
  color: #58a6ff;
}

/* 🪟 节点选择器：挂弹窗根节点的浮层（top/maxHeight 由打开时实测的页签栏底缘决定），
   背后一层点击遮罩覆盖整个弹窗 */
.picker-backdrop {
  position: absolute;
  inset: 0;
  z-index: 28;
  background: rgba(1, 4, 9, 0.35);
}

.node-picker {
  position: absolute;
  right: 12px;
  width: min(360px, 90%);
  z-index: 29;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.picker-search {
  flex: 0 0 auto;
  width: 100%;
  box-sizing: border-box;
  padding: 9px 12px;
  background: #0d1117;
  border: none;
  border-bottom: 1px solid #30363d;
  outline: none;
  color: #f0f6fc;
  font-size: 0.8rem;
}

.picker-list {
  flex: 0 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.picker-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  background: transparent;
  border: none;
  color: #c9d1d9;
  cursor: pointer;
  font-size: 0.8rem;
  text-align: left;
}

.picker-item:hover {
  background: #21262d;
}

.picker-name {
  font-weight: 600;
  color: #f0f6fc;
  white-space: nowrap;
}

.picker-domain {
  color: #8b949e;
  font-size: 0.72rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-empty {
  padding: 14px;
  color: #8b949e;
  font-size: 0.78rem;
  text-align: center;
}

/* 命令库抽屉的定位父级：只覆盖输出区，输入行与页脚始终可见 */
.terminal-main {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.terminal-output {
  flex: 1;
  padding: 16px;
  overflow-y: auto;
  font-family: 'SF Mono', 'Menlo', 'Monaco', 'Cascadia Code', 'Consolas', monospace;
  font-size: 14px;
  line-height: 1.5;
  color: #e6edf3;
  background: #0d1117;
  white-space: pre-wrap;
  word-break: break-all;
}

.output-line {
  margin-bottom: 4px;
}

.command-line {
  color: #58a6ff;
}

.result-line {
  margin: 4px 0 8px 0;
  color: #e6edf3;
  font-family: inherit;
  white-space: pre-wrap;
}

.error-line {
  color: #f85149;
}

.warn-line {
  color: #d29922;
  font-weight: bold;
}

.info-line {
  color: #8b949e;
  font-style: italic;
}

.executing-indicator {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #8b949e;
  margin-top: 8px;
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid #30363d;
  border-top-color: #58a6ff;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.terminal-input-area {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  background: #161b22;
  border-top: 1px solid #30363d;
  border-bottom: 1px solid #30363d;
  transition: border-color 0.15s;
}

/* 📢 广播模式：输入区金色描边示警 */
.terminal-input-area.batch-on {
  border-top-color: #d29922;
}

.terminal-input-area.batch-on .prompt {
  color: #d29922;
}

.batch-toggle {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: 1px solid #30363d;
  color: #8b949e;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 0.75rem;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.batch-toggle:hover {
  border-color: #d29922;
  color: #d29922;
}

.batch-toggle.active {
  background: rgba(210, 153, 34, 0.15);
  border-color: #d29922;
  color: #d29922;
}

.prompt {
  flex: 0 0 auto;
  color: #3fb950;
  font-weight: 600;
  font-family: monospace;
  margin-right: 0;
  white-space: nowrap;
}

.command-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  color: #f0f6fc;
  font-family: monospace;
  font-size: 14px;
  padding: 4px 0;
}

.command-input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.terminal-footer {
  padding: 8px 16px;
  background: #161b22;
  color: #8b949e;
  font-size: 0.75rem;
  text-align: right;
}

/* 过渡动画 */
.modal-enter-active, .modal-leave-active {
  transition: opacity 0.2s ease;
}
.modal-enter-from, .modal-leave-to {
  opacity: 0;
}
.modal-enter-active .terminal-modal {
  transition: transform 0.2s ease;
}
.modal-enter-from .terminal-modal {
  transform: scale(0.95) translateY(10px);
}
.modal-leave-to .terminal-modal {
  transform: scale(0.95) translateY(10px);
}

/* 📱 小屏：贴边少留白，关闭按钮触控目标放大 */
@media (max-width: 768px) {
  .terminal-overlay {
    padding: 12px;
  }
  .terminal-modal {
    max-height: none;
  }
  /* 🪟 页签栏横滑、页签紧凑化 */
  .terminal-tabbar {
    padding: 6px 8px;
    gap: 4px;
    -webkit-overflow-scrolling: touch;
  }
  .tab-chip {
    padding: 4px 8px;
    font-size: 0.72rem;
  }
  .tab-name {
    max-width: 96px;
  }
  .node-picker {
    left: 8px;
    right: 8px;
    width: auto;
  }
  /* 📢 广播按钮窄屏只留图标 */
  .batch-text {
    display: none;
  }
  .batch-toggle {
    padding: 4px 8px;
  }
  .terminal-title {
    font-size: 0.85rem;
  }
  .window-count {
    display: none;
  }
  .terminal-footer {
    text-align: left;
  }
}

@media (max-width: 480px) {
  .tab-name {
    max-width: 72px;
  }
  .prompt {
    font-size: 0.8rem;
  }
}
</style>
