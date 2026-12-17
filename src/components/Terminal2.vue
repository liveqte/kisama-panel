<!-- src/components/Terminal2.vue -->
<script setup lang="ts">
import { ref, shallowRef, computed, onMounted, onUnmounted, nextTick, watch , reactive } from 'vue';
import { Terminal } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import { WebLinksAddon } from 'xterm-addon-web-links';
import 'xterm/css/xterm.css';
import { Noise } from '../lib/noise';
import { AgentClient, createClientForNode, computeWsDowngradeToken, BASEINFO_TRUST_TTL_MS } from '../lib/agent-client'
import type { AgentNode } from '../types'
import { markRaw } from 'vue';
import TerminalCmdLibrary from './TerminalCmdLibrary.vue';
import { useToast } from '../composables/useToast';
import { isTouch } from '../composables/useViewport';
import { copyTextToClipboard, decodeOsc52Payload } from '../lib/clipboard';

// ============ 类型定义 ============
interface TerminalTab {
  id: string;
  name: string;
  terminal: Terminal;
  fitAddon: FitAddon;
  ws?: WebSocket;
  isActive: boolean;
  buffer: string[];
  connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
  useNoise?: boolean;
  cipher?: Noise; // 🔥 新增：明确引入 Noise 类型
  latencyMs: number | null;
  lastHeartbeatSentAt: number;
  // 🔹 心跳看门狗 / 断线自愈状态（假死连接与 Noise 失序检测）
  heartbeatTimer?: any;                    // 心跳定时器句柄（重连前必须清除）
  lastReceivedAt: number;                  // 最近一次成功读取服务端帧的时间（活跃连接可跳过心跳）
  missedHeartbeats: number;                // 连续无心跳回包次数（≥阈值判定假死）
  decryptFailures: number;                 // 连续解密失败次数（Noise nonce 失序不可恢复）
  autoReconnects: number;                  // 本轮连接周期内自动重连次数（成功建立后清零）
  reconnecting?: boolean;                  // 自动重连进行中（防重复触发）
  // 🔒 连接互斥：connectEpoch 为该标签页当前有效连接的代次号，每发起一次连接 +1。
  //    连接建立过程中（connecting）拒绝再次发起，除非上一次已断开/失败；
  //    WebSocket 回调只认发起时的代次——被新一轮连接取代的旧连接，其任何事件一律忽略，
  //    防止旧连接的 onclose/onerror 把新连接状态改写、或用新密钥去解旧握手帧而误触发自愈重连。
  connectEpoch?: number;
  connectTimer?: ReturnType<typeof setTimeout>;   // 本次连接的握手超时定时器（建立成功 / 断开 / 重连时清除）

  nodeId: string;
  wsUrl: string;
  nodeData: AgentNode;
  wsAuthVerified?: boolean;                // 本次连接是否收到过服务端数据（token 认证通过的实证）
  keyRotationRetried?: boolean;            // Noise 握手被拒后的密钥重拉重试是否已用过（握手成功后复位）

  // 🕶️ welcome 元数据帧 (agent 0.5.5+, meta=1)：shell 类型上报 + 原生无痕确认
  shellLabel?: string;                     // agent 上报的 shell 归一化名（无则回退系统推测）
  shellPath?: string;                      // agent 上报的 shell 完整路径（徽章 tooltip）
  shellGuessed?: boolean;                  // true = agent 未上报，由 baseinfo.os 推测
  nativeIncognito?: boolean;               // agent 已确认原生无痕生效（跳过面板命令注入兜底）
  legacyInjectTimer?: ReturnType<typeof setTimeout>; // 旧版 agent 无痕命令注入定时器（welcome 确认后取消）
  welcomeTimer?: ReturnType<typeof setTimeout>;      // welcome 帧超时回退推测定时器
  mouseOffUntil?: number;                // 🔥 鼠标上报抑制窗口截止时间（TUI 退出收尾，见 detectMouseOff）
  mouseSeqTail?: string;                 // 🔥 上一输出帧尾部缓存（跨帧截断的 DECSET 复位序列检测用）
  mouseModeActive?: boolean;             // 🔥 TUI 是否处于鼠标跟踪模式（DECSET h/l 双向跟踪，ctrl+c 预防开窗用）
  mouseTrackingModes?: Set<string>;      // 🔥 当前会话已启用的鼠标跟踪模式（精确增删，避免编码模式/单个模式关闭误判）
}

interface TerminalSettings {
  fontSize: number;
  theme: 'dark' | 'light';
  cursorBlink: boolean;
}

// ============ Props & Emits ============
const props = defineProps<{
  node: AgentNode;
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
  visible: boolean;
  nodeId: string;
  nodeName: string;
  wsUrl?: string;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'close'): void;
}>();

// ============ 响应式状态 ============
const { showToast } = useToast();
const containerRef = ref<HTMLElement | null>(null);
const terminalContainerRef = ref<HTMLElement | null>(null);
const settingsPanelRef = ref<HTMLElement | null>(null);

const tabs = ref<TerminalTab[]>([]);
const activeTabId = ref<string>('');
const isFullscreen = ref(false);
const showSettings = ref(false);
// 📚 自定义命令库抽屉（常用命令分组管理，点击把命令送入终端输入行）
const showCmdLib = ref(false);

// 📋 手动复制兜底面板：HTTP 非安全上下文 / 剪贴板权限被拒时，网页无法自动写剪贴板，
//    把待复制文本放进只读文本框，让用户用系统快捷键或长按菜单手动复制。
const copyFallbackVisible = ref(false);
const copyFallbackText = ref('');
const copyFallbackTextarea = ref<HTMLTextAreaElement | null>(null);
const copyFallbackHint = typeof window !== 'undefined' && !window.isSecureContext
  ? '当前页面不是 HTTPS 安全上下文，浏览器禁止网页自动写入剪贴板。请在下方文本框中按 Ctrl+C（macOS ⌘+C）或长按选择「复制」手动保存。'
  : '浏览器未允许自动写入剪贴板。请在下方文本框中按 Ctrl+C（macOS ⌘+C）或长按选择「复制」手动保存。';

// 🔹 新增：最小化状态
const isMinimized = ref(false);

// 🔹 切换最小化/还原
const toggleMinimize = () => {
  isMinimized.value = !isMinimized.value;
  
  // 还原时重新适配终端尺寸并释放数据
  if (!isMinimized.value) {
    nextTick(() => {
      // 🚀 新增：取消最小化恢复窗口时，释放当前活动 Tab 的缓存数据
      if (activeTab.value) {
        if (activeTab.value.buffer && activeTab.value.buffer.length > 0) {
          activeTab.value.buffer.forEach(data => activeTab.value!.terminal.write(data));
          activeTab.value.buffer = [];
        }
        activeTab.value.fitAddon.fit();
        activeTab.value.terminal.focus();
      }
    });
  }
};
// ✅ 新增：动态计算当前 Tab 的连接状态
const currentConnectionStatus = computed(() => {
  if (!activeTab.value) return 'disconnected';
  return activeTab.value.connectionStatus;
});
// 🔹 最近一次 WebSocket 心跳往返延迟（浏览器正常通信时采样）
const currentLatency = computed(() => {
  return activeTab.value?.latencyMs ?? null;
});
// 🕶️ 当前 Tab 的 shell 类型徽章：agent welcome 帧上报值优先，旧版 agent 回退系统推测
const currentShellLabel = computed(() => {
  return activeTab.value?.shellLabel || 'Shell';
});
const currentShellTooltip = computed(() => {
  const tab = activeTab.value;
  if (tab?.shellPath) {
    return tab.shellGuessed ? `${tab.shellPath}（由系统推测）` : tab.shellPath;
  }
  return tab?.shellGuessed ? '由系统推测（agent 版本较旧，未上报 shell 类型）' : '';
});
// welcome 帧的 shell 归一化兜底解析：去路径、去 .exe 后缀（agent 端已归一化，此处防御式再处理）
const normalizeShellName = (raw: unknown): string => {
  const name = String(raw ?? '').trim();
  if (!name) return '';
  const base = name.split(/[\\/]/).pop()?.toLowerCase() || '';
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
};
const latencyClass = computed(() => {
  const ms = currentLatency.value;
  if (ms === null) return '';
  if (ms <= 500) return 'latency-good';
  if (ms < 1000) return 'latency-mid';
  return 'latency-bad';
});
// 🔹 监听 visible 变化，关闭时重置最小化状态
watch(() => props.visible, (val) => {
  if (!val) isMinimized.value = false;
});

// 🔹 新增：最小化悬浮窗拖拽逻辑（默认位于屏幕左下角）
const floatWidgetRef = ref<HTMLElement | null>(null);
const widgetPos = ref({ left: 24, bottom: 24 }); // 默认左下角：left 24px / bottom 24px
const isDraggingWidget = ref(false);
let widgetDragStart = { mouseX: 0, mouseY: 0, left: 0, bottom: 0 };

// 🔹 最小化悬浮窗拖拽逻辑（默认位于屏幕左下角）；
//    Pointer Events 统一鼠标/触屏/触控笔（触屏原先只有 mousedown 链路无法拖动）
const onWidgetDragStart = (e: PointerEvent) => {
  // 仅响应主键；点击头部按钮（还原/关闭）时不触发拖拽
  if (e.button !== 0) return;
  if ((e.target as HTMLElement).closest('button')) return;

  isDraggingWidget.value = true;
  widgetDragStart = {
    mouseX: e.clientX,
    mouseY: e.clientY,
    left: widgetPos.value.left,
    bottom: widgetPos.value.bottom,
  };
  document.addEventListener('pointermove', onWidgetDragMove);
  document.addEventListener('pointerup', onWidgetDragEnd);
  document.addEventListener('pointercancel', onWidgetDragEnd);
  e.preventDefault(); // 防止拖拽时选中文本
};

const onWidgetDragMove = (e: PointerEvent) => {
  if (!isDraggingWidget.value) return;
  const dx = e.clientX - widgetDragStart.mouseX;
  const dy = e.clientY - widgetDragStart.mouseY;

  // 边界限制：不允许拖出视口
  const el = floatWidgetRef.value;
  const w = el?.offsetWidth || 260;
  const h = el?.offsetHeight || 90;
  const margin = 8;
  const maxLeft = Math.max(window.innerWidth - w - margin, margin);
  const maxBottom = Math.max(window.innerHeight - h - margin, margin);

  widgetPos.value = {
    left: Math.min(Math.max(widgetDragStart.left + dx, margin), maxLeft),
    bottom: Math.min(Math.max(widgetDragStart.bottom - dy, margin), maxBottom),
  };
};

const onWidgetDragEnd = () => {
  isDraggingWidget.value = false;
  document.removeEventListener('pointermove', onWidgetDragMove);
  document.removeEventListener('pointerup', onWidgetDragEnd);
  document.removeEventListener('pointercancel', onWidgetDragEnd);
};
const settings = ref<TerminalSettings>({
  fontSize: 14,
  // 🌙 主题：优先跟随应用/系统主题，仅当用户手动切换过后才使用记忆值
  theme: (() => {
    const saved = localStorage.getItem('kisama_terminal_theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  })(),
  cursorBlink: true,
});

const TERMINAL_THEMES = {
  dark: {
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#c9d1d9',
    selectionBackground: 'rgba(17, 165, 157, 0.3)',
  },
  light: {
    background: '#f8f9fa',
    foreground: '#24292e',
    cursor: '#24292e',
    selectionBackground: 'rgba(3, 102, 214, 0.2)',
    ansi: [
      '#24292e', '#cf222e', '#116329', '#7c4a03', '#0969da', '#8250df', '#0550ae', '#656d76',
      '#6e7781', '#a40e26', '#1a7f37', '#9a6700', '#0550ae', '#8250df', '#0550ae', '#656d76',
    ],
  },
};

// ============ 计算属性 ============
const activeTab = computed(() => {
  return tabs.value.find(tab => tab.id === activeTabId.value);
});

const fontSizeOptions = computed(() => {
  return [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24];
});

const client = shallowRef<AgentClient | null>(null)
/**
 * 🔀 WS 建联缓存的 baseinfo 新鲜度窗口：比全局 5 分钟信任期收紧到 2 分钟。
 * token（HMAC(session_key)）与 Noise 密钥都出自 baseinfo，过期被拒对 token 路径无自动
 * 恢复（1008 即停），因此宁可多一次真实握手也不拿旧密钥硬建联。
 */
const WS_BASEINFO_CACHE_TTL_MS = Math.min(120_000, BASEINFO_TRUST_TTL_MS)
// 核心：初始化或切换节点时，同步 Client 状态
async function initTerminalClient2(tab: TerminalTab) {
  client.value?.destroy?.()

  // 密钥格式说明：ECDSA 私钥为 PKCS#8 PEM（validatePemKey 的 'ecdsa' 通道校验）；
  // ECIES 私钥为 64 位 hex（validatePemKey 的 'ecies' 通道校验），两者均原样透传给 AgentClient，无需转换

  // 检查是否为空（优先节点配置，否则使用传入的全局配置）
  if (!tab.nodeData.ecdsaPrivateKey && !props.globalConfig?.ecdsaPrivateKey) {
    throw new Error('未配置 ECDSA 私钥，请在全局设置或节点高级设置中填写');
    return;
  }

  const newClient = createClientForNode(tab.nodeData, props.globalConfig, { timeout: 30000 });
  let baseinfo;
  try {
    // 🔀 细粒度会话策略：WS 建联刚性依赖 baseinfo 内容（noise_key 建加密通道 / session_key
    //    生成降级 token / os 预估 shell），不能像其它面板盲调目标接口 —— 改为带 TTL 的缓存读取：
    //    实例预热（lastConnected 新鲜）或共享会话归档命中时零请求直达；过期/缺失才走真实握手。
    //    注意 WS 的缓存窗口取 2 分钟（严格的 token/Noise 密钥新鲜度）：密钥已被节点轮换时
    //    Noise 路径由 WS 1000 恢复路径（重跑此处取新密钥）兜底；token 路径无自动恢复，
    //    保守窗口把「拿过期 token 被拒（1008 且无重试）」的概率压到最低。
    baseinfo = await newClient.getBaseInfo({ maxAgeMs: WS_BASEINFO_CACHE_TTL_MS });
    client.value = newClient;
  } catch (err: any) {
    throw new Error(`[初始化失败] ${err.message}`);
  }
  return baseinfo
}
// ============ Terminal 管理 ============
// 💡 全模块共享编解码器（无状态可复用，原先每帧/每击键 new 一次）
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 打开手动复制兜底面板：只读文本域自动聚焦并全选，Ctrl+C / ⌘+C 即可复制 */
const openCopyFallback = (text: string) => {
  if (!text) return;
  copyFallbackText.value = text;
  copyFallbackVisible.value = true;
  // 触屏设备不自动聚焦只读文本域，避免部分浏览器弹出软键盘遮挡面板；
  // 用户可点「全选」或长按文本手动选择。
  if (isTouch.value) return;
  nextTick(() => {
    const ta = copyFallbackTextarea.value;
    if (ta) {
      ta.focus();
      ta.select();
    }
  });
};

const closeCopyFallback = () => {
  copyFallbackVisible.value = false;
  copyFallbackText.value = '';
  // 触屏关闭后不主动聚焦终端，避免自动弹出软键盘
  if (!isTouch.value) nextTick(() => activeTab.value?.terminal.focus());
};

const selectCopyFallbackText = () => {
  const ta = copyFallbackTextarea.value;
  if (ta) {
    ta.focus();
    ta.select();
  }
};

const retryCopyFallback = async () => {
  const ok = await copyTextToClipboard(copyFallbackText.value);
  if (ok) {
    closeCopyFallback();
    showToast('已复制到剪贴板', 'success');
  } else {
    showToast('浏览器仍拒绝自动复制，请在文本框中按 Ctrl+C / ⌘+C 手动复制', 'error');
  }
};

const createTerminal = (): { terminal: Terminal; fitAddon: FitAddon } => {
  const fitAddon = new FitAddon();
  const webLinksAddon = new WebLinksAddon();
  
  const terminal = new Terminal({
    fontSize: settings.value.fontSize,
    fontFamily: '"JetBrains Mono", "Fira Code", Consolas, Menlo, Monaco, "Courier New", monospace',
    theme: TERMINAL_THEMES[settings.value.theme],
    cursorBlink: settings.value.cursorBlink,
    cursorStyle: 'block',
    scrollback: 10000,
    tabStopWidth: 4,
    convertEol: true,
    // macOS 上允许 Option+拖动强制本地框选（Windows/Linux 由 xterm 内置的 Shift+拖动承担），
    // TUI 接管鼠标后仍能选中文字，再点工具栏「复制选区」或右键复制。
    macOptionClickForcesSelection: true,
  });
  
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(webLinksAddon);

  // 🔥 OSC 52 剪贴板写入：TUI 程序（opencode/vim/tmux 等）的"复制"走该序列
  //    （ESC ] 52 ; c ; <base64> ST），xterm 5.3 默认静默丢弃 → TUI 自报
  //    「已复制」而真实剪贴板为空。真实 SSH 正常是因为本地终端模拟器处理了它。
  //    成功不弹面板 toast（TUI 自带提示，避免双重）；失败时打开「手动复制」面板，
  //    把文本交给用户手动复制（HTTP 非安全上下文下 navigator.clipboard 不可用）。
  terminal.parser.registerOscHandler(52, (data) => {
    const text = decodeOsc52Payload(data);
    if (text) {
      copyTextToClipboard(text).then(ok => {
        if (!ok) openCopyFallback(text);
      });
    }
    return true; // 一律消费（含安全忽略的读取请求），禁止落入未知 OSC
  });

  return { terminal, fitAddon };
};

// ============ TUI 退出残余鼠标上报抑制 ============
// 🔥 现象：opencode/vim/htop 等开启鼠标跟踪（SGR 1006 + any-motion 1003）的 TUI 退出后，
//    shell 提示符后出现 "35;67;23M35;69;23M..." 类乱码。
// 根因：TUI 退出时向终端下发 mouse-off 复位序列（DECSET ?1000/1002/1003/1006l，常伴随 ?1049l），
//    但 xterm 对退出输出是分块异步解析的——解析完成前的鼠标移动仍被当作鼠标事件转发进 PTY；
//    bash 从未申请鼠标模式，readline 吃掉 \x1b[< 前缀后，参数段就成了字面文本落在提示符后。
// 修法（两层）：① 渲染源头（write 之前）检测到复位序列时立即开 300ms 抑制窗，丢弃窗口期内
//    鼠标上报形态的 onData（SGR \x1b[<b;x;yM|m 与 X10 \x1b[M+3字节）；② 但退出按键到复位序列
//    经 WS 回到浏览器存在一个 RTT 空窗（中转/高延迟节点可达数百 ms），期间鼠标移动仍在被转发——
//    故跟踪鼠标模式状态（DECSET h/l 双向检测），onData 见到 ctrl+c 且鼠标模式激活时预防性开
//    1000ms 抑制窗（ctrl+c 本身照发不误；窗口内 TUI 若未退出仅短暂无鼠标输入，无副作用）。
//    正常键盘输入不匹配上报形态、不受影响；主屏 shell 会话无鼠标模式，窗口不会开启。
const MOUSE_REPORT_RE = /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\x20-\xff]{3})+$/;
const MOUSE_MODE_SCAN_RE = /\x1b\[\?([\d;]+)([hl])/g;
// xterm 5.3 支持的鼠标模式：9/1000/1002/1003 为跟踪模式（会真正产生上报），
// 1006/1016 只决定上报编码；1049 为备用屏切换（TUI 退出时通常伴随鼠标复位）。
const MOUSE_TRACKING_MODES = new Set(['9', '1000', '1002', '1003']);
const MOUSE_OFF_MODES = new Set([...MOUSE_TRACKING_MODES, '1006', '1016', '1049']);
const MOUSE_SUPPRESS_MS = 300;
const MOUSE_EXIT_SUPPRESS_MS = 1000;
// 本地解析器复位序列：连接断开时远端 TUI 已无法下发 mouse-off，必须由面板主动写 DECRST
// 关闭 xterm 内部的鼠标跟踪/编码模式，否则拖动选择文字会被当作鼠标上报转发给新会话。
const MOUSE_RESET_SEQ = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1016l';

/** 渲染源头检测：每个到达的 PTY 输出帧调用一次；跟踪鼠标模式状态并在复位时开启抑制窗口 */
function detectMouseOff(tab: TerminalTab, chunk: string): void {
  if (!chunk) return;
  // 转义序列可能被 WS/PTY 拆帧截断：保留上一帧尾部 24 字符拼接后再扫，扫完更新尾部缓存
  const data = (tab.mouseSeqTail || '') + chunk;
  tab.mouseSeqTail = data.slice(-24);
  if (!data.includes('\x1b[?')) return;
  const trackingModes = tab.mouseTrackingModes || (tab.mouseTrackingModes = new Set<string>());
  let m: RegExpExecArray | null;
  MOUSE_MODE_SCAN_RE.lastIndex = 0;
  while ((m = MOUSE_MODE_SCAN_RE.exec(data)) !== null) {
    const enabled = m[2] === 'h';
    const modes = m[1].split(';');
    let trackingChanged = false;
    for (const mode of modes) {
      if (MOUSE_TRACKING_MODES.has(mode)) {
        if (enabled) trackingModes.add(mode);
        else trackingModes.delete(mode);
        trackingChanged = true;
      }
      if (!enabled && MOUSE_OFF_MODES.has(mode)) {
        tab.mouseOffUntil = Date.now() + MOUSE_SUPPRESS_MS;
      }
    }
    if (trackingChanged) {
      tab.mouseModeActive = trackingModes.size > 0;
      // 新会话/新 TUI 重新申请鼠标模式：立即解除上一轮退出留下的抑制窗，
      // 避免 TUI 快速重启时鼠标输入被短暂吞掉
      if (enabled) tab.mouseOffUntil = 0;
    }
  }
}

/**
 * 连接断开/会话重建时复位本地 xterm 的鼠标跟踪模式。
 * 背景：TUI 正常退出会下发 ?1000l 等复位序列，但网络中断/进程被杀时序列永远到不了，
 * xterm 内部会一直停留在鼠标跟踪模式——用户拖动选择文字时，xterm 不进入选区而是持续
 * 产出 SGR 鼠标上报；重连后新 shell 的 readline 吃掉 \x1b[< 前缀，参数段就以
 * "0;19;43M..." 形式回显在提示符后。这里在连接生命周期收尾时主动关闭本地模式。
 */
function resetLocalMouseTracking(tab: TerminalTab): void {
  tab.mouseModeActive = false;
  tab.mouseTrackingModes?.clear();
  tab.mouseSeqTail = '';
  tab.mouseOffUntil = Date.now() + MOUSE_SUPPRESS_MS;
  try {
    tab.terminal.write(MOUSE_RESET_SEQ);
  } catch { /* 终端已销毁（关闭标签页/组件卸载）：忽略 */ }
}

/** 输入侧守门：未连接、当前会话未开启鼠标跟踪或处于抑制窗口时，鼠标上报形态输入不转发给 PTY */
function isStrayMouseReport(tab: TerminalTab, data: string): boolean {
  if (!MOUSE_REPORT_RE.test(data)) return false;
  // 断开/建连期间绝不转发鼠标上报；当前会话没重新声明鼠标模式（旧 TUI 残留）也丢弃。
  // 新会话里的 vim/htop 等启动时会重新发 DECSET h，detectMouseOff 会置回 active。
  if (tab.connectionStatus !== 'connected' || !tab.mouseModeActive) return true;
  return !!tab.mouseOffUntil && Date.now() < tab.mouseOffUntil;
}

// 🔥 专门处理大文本切片串行发送的工具函数
//    bracketedPaste 缺省跟随远端应用的 DECSET 2004 状态（xterm 的 modes 实时同步）：
//    pi / bash / nano 等开启括号粘贴后，整段文本必须包在 \x1b[200~ ... \x1b[201~ 内，
//    远端才会当成「一次粘贴」而不是逐行回车——否则多行提示词在 pi 里会变成多条排队消息。
function sendLargeTextInChunks(text: string, tab: any, options: { bracketedPaste?: boolean } = {}) {
  // 💡 ✨【兼顾方案】：统一归一化为纯 \r（回车）作为行分隔符，与真实终端模拟器粘贴行为一致
  // - nano（raw 模式）：\r 即换行并归零列，避免裸 \n 只下移不回车导致的“吞换行/行错位”
  // - shell（cooked 模式，icrnl 开启）：\r 被翻译为 \n，单行换行正常，
  //   且 "\"+回车 仍被识别为反斜杠多行续接（\），不会提前截断执行
  const normalizedText = text.replace(/\r\n/g, '\r').replace(/[\r\n]/g, '\r');
  const bracketedPaste = options.bracketedPaste
    ?? tab?.terminal?.modes?.bracketedPasteMode === true;
  const pasteStart = bracketedPaste ? '\x1b[200~' : '';
  const pasteEnd = bracketedPaste ? '\x1b[201~' : '';

  const chunkSize = 128; // 稍微收紧单包体积，给高压密文环境下留足回显空间
  let offset = 0;

  function writeChunk(chunk: string) {
    if (!chunk) return;
    if (tab.ws && tab.ws.readyState === WebSocket.OPEN) {
      const encoded = textEncoder.encode(chunk);
      // 对齐您原有的 Noise 握手和加密状态判定逻辑
      if (tab.useNoise && tab.cipher?.isEstablished) {
        tab.ws.send(tab.cipher.encrypt(encoded) as any);
      } else {
        tab.ws.send(encoded);
      }
    }
  }

  function sendNextChunk() {
    // 文本为空时也要补结束标记；正常路径把结束标记拼在最后一包内容尾部，
    // 保证它不会被切片截断成半截转义序列
    if (offset >= normalizedText.length) {
      writeChunk(pasteEnd);
      return;
    }

    const chunk = normalizedText.slice(offset, offset + chunkSize);
    offset += chunkSize;

    writeChunk(offset >= normalizedText.length ? chunk + pasteEnd : chunk);
    // 每包严格保持 15ms 间隔，让远程 Linux 缓冲区稳步吞噬数据
    if (offset < normalizedText.length) setTimeout(sendNextChunk, 15);
  }
  writeChunk(pasteStart);
  sendNextChunk();
}

const addTab = () => {
  const id = `tab-${Date.now()}`;
  const { terminal, fitAddon } = createTerminal();
  
  // 🔥 修复：使用 reactive 包裹对象，使其从诞生起就是响应式的
  const newTab = reactive<TerminalTab>({
    id,
    name: props.nodeName,         // 🔥 使用节点名称作为标签名，而不是 "标签 1"
    nodeId: props.nodeId,         // 🔥 绑定节点 ID
    wsUrl: props.wsUrl || '',     // 🔥 绑定连接地址
    nodeData: props.node,         // 🔥 保存当前节点的配置快照
    // 💡 markRaw：xterm 实例对象图庞大且高频 write，被 reactive 深代理后
    //    每帧输出都走 Proxy 拦截（对照下方 cipher 的 markRaw 先例）
    terminal: markRaw(terminal),
    fitAddon: markRaw(fitAddon),
    isActive: true,
    buffer: [],
    connectionStatus: 'connecting',
    latencyMs: null,
    lastHeartbeatSentAt: 0,
    lastReceivedAt: 0,
    missedHeartbeats: 0,
    decryptFailures: 0,
    autoReconnects: 0,
    reconnecting: false,
    mouseModeActive: false,
    mouseTrackingModes: markRaw(new Set<string>()),
  });
  
  tabs.value.forEach(tab => {
    tab.isActive = false;
  });
  
  tabs.value.push(newTab);
  activeTabId.value = id;
  
  nextTick(() => {
    const container = document.getElementById(`terminal-container-${id}`);
    if (container) {
      terminal.open(container);
      fitAddon.fit();
      terminal.focus();
      if (terminal.textarea) {
        terminal.textarea.addEventListener('paste', (event: ClipboardEvent) => {
          // 强行制止事件向下投递，彻底让 xterm.js 的内部原生粘贴流“失聪”
          event.preventDefault();
          event.stopPropagation();
          
          const text = event.clipboardData?.getData('text') || '';
          if (text) {
            // 移交给洗涤后的切片分块发送函数
            sendLargeTextInChunks(text, newTab);
          }
        }, { capture: true }); // 稳稳开启核心捕获阶段拦截
      }
      terminal.onData(data => {
        // 🔥 ctrl+c 在鼠标模式 TUI 内多为退出/取消信号：预防性开窗覆盖复位序列到达前的 RTT 空窗，
        //    窗口内的鼠标上报会被下方守门丢弃；ctrl+c 本身不匹配上报形态、照常发出（SIGINT 必须送达）
        if (data === '\x03' && (newTab as unknown as TerminalTab).mouseModeActive) {
          (newTab as unknown as TerminalTab).mouseOffUntil = Date.now() + MOUSE_EXIT_SUPPRESS_MS;
        }
        // 🔥 TUI 退出收尾期的残余鼠标上报直接丢弃（见 detectMouseOff 注释），防止 "35;67;23M" 类乱码落进 shell
        if (isStrayMouseReport(newTab as unknown as TerminalTab, data)) return;
        if (newTab.ws && newTab.ws.readyState === WebSocket.OPEN) {
          if (newTab.useNoise) {
            const cipher = newTab.cipher;
            if (cipher && cipher.isEstablished) {
              // 终端数据（字符）转二进制 -> 加密 -> 发送
              const encrypted = cipher.encrypt(textEncoder.encode(data));
              newTab.ws.send(encrypted as any);
            }
          } else {
            // 明文直发
            newTab.ws.send(textEncoder.encode(data));
          }
        } else if (data === '\r') {
          // 🔒 连接建立过程中按回车不重复发起（connectWebSocket 内部按状态拦截）：
          //    仅在上一轮连接已断开 / 出错时才手动重连
          if ((newTab as unknown as TerminalTab).connectionStatus === 'connecting') return;
          terminal.writeln('\r\n\x1b[1;36m🔄 正在尝试重新连接...\x1b[0m');
          connectWebSocket(newTab as unknown as TerminalTab);
        }
      });

      terminal.onResize(({ cols, rows }) => {
        if (newTab.ws && newTab.ws.readyState === WebSocket.OPEN) {
          const resizePayload = JSON.stringify({ type: 'resize', cols, rows });
          
          // 🔥 区分是否使用加密
          if (newTab.useNoise) {
            const cipher = newTab.cipher;
            if (cipher && cipher.isEstablished) {
              try {
                const encrypted = cipher.encrypt(textEncoder.encode(resizePayload));
                newTab.ws.send(encrypted as any);
              } catch (err) {
                console.error("Resize 加密发送失败:", err);
              }
            }
          } else {
            // 明文直发
            newTab.ws.send(textEncoder.encode(resizePayload));
          }
        }
      });
      connectWebSocket(newTab as unknown as TerminalTab);
    }
  });
};

const closeTab = (tabId: string, event?: Event) => {
  event?.stopPropagation();
  
  const index = tabs.value.findIndex(tab => tab.id === tabId);
  if (index === -1) return;
  
  const tab = tabs.value[index];
  
  // 🔒 关闭标签页：先让连接代次失效并停掉握手超时，随后 WS 的 onclose 会被代次守卫忽略
  //    （否则会向已销毁的终端打印「连接已断开」）
  stopHeartbeat(tab as unknown as TerminalTab);
  if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
  if (tab.welcomeTimer) { clearTimeout(tab.welcomeTimer); tab.welcomeTimer = undefined; }
  if (tab.legacyInjectTimer) { clearTimeout(tab.legacyInjectTimer); tab.legacyInjectTimer = undefined; }
  tab.connectEpoch = (tab.connectEpoch ?? 0) + 1;

  // 关闭 WebSocket 连接
  if (tab.ws) {
    tab.ws.close();
  }
  // 🔥 新增：释放 Noise 占用的 WASM 内存
  if (tab.cipher) {
    tab.cipher.destroy();
    tab.cipher = undefined;
  }
  // 销毁终端
  tab.terminal.dispose();
  
  tabs.value.splice(index, 1);
  
  // 如果关闭的是当前标签，激活下一个
  if (activeTabId.value === tabId && tabs.value.length > 0) {
    const newIndex = Math.min(index, tabs.value.length - 1);
    switchTab(tabs.value[newIndex].id);
  } else if (tabs.value.length === 0) {
    activeTabId.value = '';
    emit('update:visible', false);
    emit('close');
  }
};

const switchTab = (tabId: string) => {
  tabs.value.forEach(tab => {
    tab.isActive = tab.id === tabId;
  });
  activeTabId.value = tabId;
  
  nextTick(() => {
    const tab = tabs.value.find(t => t.id === tabId);
    if (tab) {
      // 🚀 新增：切回该标签时，如果存在积压的缓存数据，批量写入
      if (tab.buffer && tab.buffer.length > 0) {
        tab.buffer.forEach(data => tab.terminal.write(data));
        tab.buffer = []; // 写入后清空
      }
      tab.fitAddon.fit();
      tab.terminal.focus();
    }
  });
};

// ============ 标签页拖拽排序（鼠标按住 TAB 横向拖动调换位置） ============
// HTML5 DnD + 悬停实时插队：拖过目标标签时按鼠标相对中点位置决定插前/插后，
// no-op 守卫（insertIndex 命中自身原位）同时防止 Vue 移动 DOM 后的抖动振荡
const dragTabId = ref<string>('');

const onTabDragStart = (tabId: string, e: DragEvent) => {
  dragTabId.value = tabId;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    // Firefox 必须先 setData 才会启动拖拽
    e.dataTransfer.setData('text/plain', tabId);
  }
};

const onTabDragOver = (tabId: string, e: DragEvent) => {
  if (!dragTabId.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (tabId === dragTabId.value) return;

  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const hoverIndex = tabs.value.findIndex(t => t.id === tabId);
  const insertIndex = e.clientX < rect.left + rect.width / 2 ? hoverIndex : hoverIndex + 1;
  const from = tabs.value.findIndex(t => t.id === dragTabId.value);
  if (from === -1 || insertIndex === from || insertIndex === from + 1) return;

  const [moved] = tabs.value.splice(from, 1);
  tabs.value.splice(insertIndex > from ? insertIndex - 1 : insertIndex, 0, moved);
};

// 放在标签上：位置已由 dragover 实时调好，仅需阻断冒泡（避免触发空白区的“移到末尾”）
const onTabDrop = (e: DragEvent) => {
  e.preventDefault();
};

// 拖到标签栏空白处 / 加号区域 = 移到末尾
const onTabsDragOver = (e: DragEvent) => {
  if (!dragTabId.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
};

const onTabsDrop = (e: DragEvent) => {
  if (!dragTabId.value) return;
  e.preventDefault();
  const from = tabs.value.findIndex(t => t.id === dragTabId.value);
  if (from !== -1 && from !== tabs.value.length - 1) {
    const [moved] = tabs.value.splice(from, 1);
    tabs.value.push(moved);
  }
};

const onTabDragEnd = () => {
  dragTabId.value = '';
};

// ============ 心跳看门狗 & 断线自愈 ============
const HEARTBEAT_INTERVAL_MS = 10000;   // 心跳发送间隔
const HEARTBEAT_MAX_MISSED = 3;        // 连续 3 次心跳无回包（≈30s）判定连接假死
const DECRYPT_MAX_FAILURES = 3;        // 连续 3 帧解密失败判定 Noise nonce 失序
const MAX_AUTO_RECONNECTS = 3;         // 单轮连接周期内自动重连上限（防离线节点无限循环）
// 🔒 握手超时：连接互斥生效后「连接中」不能再靠重复回车重试，节点不应答导致 WS 长期停在
//    CONNECTING 时必须主动判负，把状态交还为可重连（error），否则标签页会永久卡在「连接中」。
const WS_HANDSHAKE_TIMEOUT_MS = 15000;

// 心跳同时兼任存活探测：连接假死（网络波动半开连接）时 WS 不会触发
// onerror/onclose，必须靠心跳超时主动判定并重建。
const sendHeartbeat = (tab: TerminalTab) => {
  if (!tab.ws || tab.ws.readyState !== WebSocket.OPEN) return;
  // 近期有服务端数据流入即为存活证明：跳过心跳（顺带避免心跳回包
  // 与 PTY 输出洪流在旧版 agent 上竞争发送顺序导致解密失序）
  if (Date.now() - tab.lastReceivedAt < HEARTBEAT_INTERVAL_MS) {
    tab.missedHeartbeats = 0;
    return;
  }
  tab.missedHeartbeats++;
  if (tab.missedHeartbeats >= HEARTBEAT_MAX_MISSED) {
    reconnectTab(tab, `心跳连续 ${tab.missedHeartbeats} 次无响应，连接疑似假死`);
    return;
  }
  tab.lastHeartbeatSentAt = Date.now();
  const heartbeatPayload = JSON.stringify({ type: 'heartbeat' });

  if (tab.useNoise && tab.cipher?.isEstablished) {
    const encrypted = tab.cipher.encrypt(textEncoder.encode(heartbeatPayload));
    tab.ws.send(encrypted as any);
  } else {
    tab.ws.send(textEncoder.encode(heartbeatPayload));
  }
};

const startHeartbeat = (tab: TerminalTab) => {
  stopHeartbeat(tab);
  tab.heartbeatTimer = setInterval(() => sendHeartbeat(tab), HEARTBEAT_INTERVAL_MS);
};

const stopHeartbeat = (tab: TerminalTab) => {
  if (tab.heartbeatTimer) {
    clearInterval(tab.heartbeatTimer);
    tab.heartbeatTimer = null;
  }
};

// 断线自愈：关闭当前 WS 并重建。新连接 = 新 Noise 握手 = 全新密钥流，
// 是心跳假死 / 解密失序这两种无法在原连接上恢复的场景的唯一出路。
const reconnectTab = (tab: TerminalTab, reason: string) => {
  if (tab.reconnecting) return;
  tab.reconnecting = true;
  stopHeartbeat(tab);
  tab.autoReconnects++;
  if (tab.autoReconnects > MAX_AUTO_RECONNECTS) {
    tab.reconnecting = false;
    try { tab.ws?.close(); } catch {}
    tab.connectionStatus = 'disconnected';
    resetLocalMouseTracking(tab);
    tab.terminal.writeln(`\r\n\x1b[1;31m✗ ${reason}，自动重连 ${MAX_AUTO_RECONNECTS} 次均未恢复，请检查节点网络后按 <Enter> 键手动重连。\x1b[0m`);
    return;
  }
  tab.terminal.writeln(`\r\n\x1b[1;33m⚠️ ${reason}，正在自动重连（第 ${tab.autoReconnects}/${MAX_AUTO_RECONNECTS} 次）...\x1b[0m`);
  // 🔒 先让当前连接代次失效再关闭：其随后的 onclose 会被代次守卫忽略，
  //    不会在下方延迟重连之前把状态改写或打印「连接已断开」
  stopHeartbeat(tab);
  if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
  tab.connectEpoch = (tab.connectEpoch ?? 0) + 1;
  try { tab.ws?.close(); } catch {}
  tab.connectionStatus = 'disconnected';
  resetLocalMouseTracking(tab);
  setTimeout(() => {
    tab.reconnecting = false;
    if (!tabs.value.includes(tab)) return; // 标签页已被用户关闭
    connectWebSocket(tab);
  }, 1000);
};

// ============ WebSocket 连接 (方案 B 动态监听完美擦除版) ============
// ============ WebSocket 连接 (方案 B 动态监听完美擦除 + 作用域修复版) ============
const connectWebSocket = async (tab: TerminalTab) => {
  // 🔒 连接互斥：上一轮连接仍在建立中（拉配置 / 协商加密 / WS 握手）时拒绝再次发起，
  //    除非该轮已断开或失败。否则旧 WS 会被覆盖成关不掉的孤儿连接，其回调还会污染新连接状态。
  //    新标签页首次连接放行（connectEpoch 尚未分配）；自动重连（reconnectTab）已先主动关闭
  //    旧连接并置 reconnecting，属于"已断开后重连"，放行。
  if (tab.connectionStatus === 'connecting' && !tab.reconnecting && (tab.connectEpoch ?? 0) > 0) return;
  const epoch = (tab.connectEpoch ?? 0) + 1;
  tab.connectEpoch = epoch;
  // 发起新连接前先复位本地鼠标模式：无论上一轮是正常断开还是异常断开（onclose 可能因代次
  // 守卫被跳过），都保证新 shell 会话不会继承旧 TUI 残留的鼠标跟踪状态。
  resetLocalMouseTracking(tab);

  if (!props.wsUrl) {
    // 💡 原为调试残留（写死 INCUDAL/主机名提示符伪装已连接），改为真实错误说明
    tab.terminal.writeln(`\x1b[1;31m✗ 节点「${props.nodeName}」未提供终端连接地址（wsUrl 为空），无法建立会话\x1b[0m`);
    // 置为可重连状态：互斥生效后停留在初始 connecting 会导致按回车也无法重试
    tab.connectionStatus = 'error';
    return;
  }

  // 🚀 【核心修复】initCmdSent 保持在 try 块上方，建立完整的函数作用域
  // （心跳收发已提升为 tab 级函数，供看门狗与自动重连共用）
  let initCmdSent = false;
  
  try {
    tab.connectionStatus = 'connecting';
    tab.terminal.writeln('\x1b[1;33m正在获取节点配置...\x1b[0m');
    
    const baseinfo = await initTerminalClient2(tab);
    if (!baseinfo || !baseinfo.noise_key) {
      throw new Error("节点返回的数据中缺失 noise_key 配置");
    }
    
    // 🔥 新增：根据系统判断是 Windows (PowerShell) 还是 Unix (Bash)，用于发送兼容的无痕预命令
    const isWindows = (baseinfo.os || '').toLowerCase().includes('windows');
    
    const CONTROL_PRIVATE_KEY = baseinfo.noise_key.controller.private;
    const AGENT_PUBLIC_KEY = baseinfo.noise_key.agent.public;
    
    const baseURL = (client.value as any)?.baseURL || '';
    tab.useNoise = tab.nodeData?.forceNoiseWss || !baseURL.startsWith('https://');

    if (tab.useNoise) {
      if (tab.nodeData?.forceNoiseWss) {
        tab.terminal.writeln('\x1b[1;35m🛡️ [安全策略] 已开启强制 Noise 加密，正在初始化安全通道...\x1b[0m');
      } else {
        tab.terminal.writeln('\x1b[1;33m⚠️ 当前为 HTTP 环境，自动启用 Noise 安全通道...\x1b[0m');
      }
      if (tab.cipher) {
        tab.cipher.destroy();
        tab.cipher = undefined;
      }
      const cipher = await Noise.create(true, CONTROL_PRIVATE_KEY, AGENT_PUBLIC_KEY);
      tab.cipher = markRaw(cipher) as unknown as Noise;
      
    } else {
      tab.terminal.writeln('\x1b[1;32m🔒 检测到 HTTPS 安全通道，将使用 Token 认证进行标准传输...\x1b[0m');
    }

    const uniqueRequestId = `${tab.nodeId}_${tab.id}`;
    // meta=1: 面板可解析 agent 控制帧（welcome shell 元数据，0.5.5+，旧 agent 忽略）
    // incognito=1: 请求原生无痕会话（节点设置默认开启；旧 agent 忽略，由面板命令注入兜底）
    const incognitoRequested = tab.nodeData?.incognitoMode !== false;
    let wsUrl = `${tab.wsUrl}?request_id=${uniqueRequestId}&meta=1${incognitoRequested ? '&incognito=1' : ''}`;

    if (!tab.useNoise) {
      // token = Base64(HMAC-SHA256(base64decode(session_key), "kisama-ws-token-v1"))（agent ≥ 0.4.8）
      if (!baseinfo.session_key) {
        // DEBUG 模式（x-encrypted: false）：认证形同虚设，session_key 允许缺失——
        // 不生成 HMAC 降级 token，也不阻断；改走 token 为空的 Noise/明文降级路径
        //（agent 端 ws.go#StartSession 中 token=="" ⇒ useNoise=true，免验签直连）。
        // 生产明文认证模式（x-encrypted: plain，PHP 独有）：服务端恒不下发 session_key，
        // 同样放行（PHP 版本本就不支持 terminal，WS 将以明确原因拒绝）。
        if (!client.value?.isPlaintextMode && !client.value?.isPlainAuthMode) {
          throw new Error("节点未下发 session_key，无法生成 WS 认证 token");
        }
      } else {
        wsUrl += `&token=${encodeURIComponent(computeWsDowngradeToken(baseinfo.session_key))}`;
      }
    }

    // 🔒 发起新连接前关闭遗留的旧连接（error/disconnected 态下它可能仍停留在 CONNECTING/OPEN）：
    //    其后续事件由代次守卫忽略，这里只负责阻止孤儿连接堆积
    if (tab.ws && tab.ws.readyState !== WebSocket.CLOSED && tab.ws.readyState !== WebSocket.CLOSING) {
      try { tab.ws.close(); } catch {}
    }
    tab.ws = markRaw(new WebSocket(wsUrl));
    tab.ws.binaryType = 'arraybuffer';
    // 🔒 本次连接的握手超时：到期仍未"真正建立"则判负（仅当前代次生效）。
    //    判定以 connectionStatus 为准而非 readyState——加密模式下 WS 已连通（OPEN）但
    //    加密协商未完成时同样视为建立中；节点不应答就必须主动判负，否则标签页会
    //    永久卡在「连接中」（互斥生效后不能再靠重复回车重试）
    if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
    tab.connectTimer = setTimeout(() => {
      tab.connectTimer = undefined;
      // 已被更新的连接取代：本定时器作废
      if (tab.connectEpoch !== epoch) return;
      if (tab.connectionStatus === 'connected') return;
      // 🔒 让本代次失效后再关闭：随后 close 触发的 onclose 由代次守卫忽略，
      //    状态定格为 error，不会被「连接已断开」提示覆盖
      tab.connectEpoch = (tab.connectEpoch ?? 0) + 1;
      const ws = tab.ws;
      if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
        try { ws.close(); } catch {}
      }
      stopHeartbeat(tab);
      tab.connectionStatus = 'error';
      resetLocalMouseTracking(tab);
      tab.terminal.writeln(`\r\n\x1b[1;31m✗ 连接超时（${WS_HANDSHAKE_TIMEOUT_MS / 1000} 秒内节点未应答）。按 <Enter> 键重新连接...\x1b[0m`);
    }, WS_HANDSHAKE_TIMEOUT_MS);
    // 每次连接尝试重置认证实证哨兵，供 onclose 判断 1008 是否发生在认证通过前
    tab.wsAuthVerified = false;
    // 每次连接重置看门狗计数（新连接 = 新密钥流，历史失序不作数）
    tab.lastReceivedAt = 0;
    tab.missedHeartbeats = 0;
    tab.decryptFailures = 0;

    // 🕶️ 每次连接周期重置 shell 元数据状态（welcome 帧由 agent 每次连接重新推送），
    // 并开启 welcome 超时回退：5s 未收到（旧版 agent）则按 baseinfo.os 推测徽章文案
    if (tab.legacyInjectTimer) { clearTimeout(tab.legacyInjectTimer); tab.legacyInjectTimer = undefined; }
    if (tab.welcomeTimer) { clearTimeout(tab.welcomeTimer); tab.welcomeTimer = undefined; }
    tab.shellLabel = undefined;
    tab.shellPath = undefined;
    tab.shellGuessed = undefined;
    tab.nativeIncognito = false;
    const guessedShell = isWindows
      ? 'powershell'
      : ((baseinfo.os || '').toLowerCase().includes('alpine') ? 'ash' : 'bash');
    tab.welcomeTimer = setTimeout(() => {
      tab.welcomeTimer = undefined;
      if (!tab.shellLabel) {
        tab.shellLabel = guessedShell;
        tab.shellGuessed = true;
      }
    }, 5000);

    // 🔒 代次守卫：以下回调绑定的是"发起时"的 WebSocket。若期间标签页已被新一轮连接取代
    //    （epoch 不再相等），说明本连接已过期，其任何事件都不得改写标签页状态。
    const wsOfThisEpoch = tab.ws;
    const isStale = () => tab.connectEpoch !== epoch || tab.ws !== wsOfThisEpoch;
    const clearConnectTimer = () => {
      if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
    };

    tab.ws.onopen = async () => {
      if (isStale()) return;
      // 💡 注意：此处不清握手超时——加密模式下 WS 已通但加密协商尚未完成，
      //    连接仍属「建立中」；超时统一在状态变为 connected 的两处清除。
      if (tab.useNoise) {
        if (!tab.cipher) {
          tab.terminal.writeln('\r\n\x1b[1;31m✗ 加密模块未初始化\x1b[0m');
          return;
        }
        try {
          const cipher = tab.cipher;
          const msg1 = cipher.processHandshake(new Uint8Array(0));
          tab.ws?.send(msg1 as any);
          tab.terminal.writeln('\x1b[1;34m🔒 正在协商端到端加密...\x1b[0m');
        } catch (err) {
          tab.terminal.writeln(`\r\n\x1b[1;31m✗ 握手发起失败: ${err}\x1b[0m`);
          tab.ws?.close();
        }
      } else {
        tab.terminal.writeln('\x1b[1;32m✓ 终端通道已建立\x1b[0m');
        tab.connectionStatus = 'connected';
        // 连接真正建立：撤销握手超时
        clearConnectTimer();
        // 连接完全建立：清零自动重连计数，开启新的连接周期
        tab.autoReconnects = 0;
        startHeartbeat(tab);
        const resizePayload = JSON.stringify({ type: 'resize', cols: tab.terminal.cols, rows: tab.terminal.rows });
        tab.ws?.send(textEncoder.encode(resizePayload));
      }
    };
    
    tab.ws.onmessage = (event) => {
      if (isStale()) return;
      let dataToWrite: string | Uint8Array | null = null;

      // 非加密模式下，收到任何服务端消息（含心跳）即证明 token 认证通过，
      // 供 onclose 区分"认证被拒"与"认证通过后断开"
      if (!tab.useNoise) tab.wsAuthVerified = true;

      // ==================== 1. 加密状态下的解密与握手流程 ====================
      if (tab.useNoise) {
        if (!tab.cipher) return;
        const cipher = tab.cipher;
        
        if (event.data instanceof ArrayBuffer) {
          const rawBytes = new Uint8Array(event.data);
          
          if (!cipher.isEstablished) {
            try {
              const msg3 = cipher.processHandshake(rawBytes);
              if (msg3.length > 0) tab.ws?.send(msg3 as any);
              
              if (cipher.isEstablished) {
                tab.terminal.writeln('\x1b[1;32m✓ 握手成功，加密通道已建立\x1b[0m');
                tab.connectionStatus = 'connected';
                // 连接真正建立：撤销握手超时
                clearConnectTimer();
                // 握手成功后复位一次性重试哨兵
                tab.keyRotationRetried = false;
                // 连接完全建立：清零自动重连计数，开启新的连接周期
                tab.autoReconnects = 0;

                startHeartbeat(tab);
                
                const resizePayload = JSON.stringify({ type: 'resize', cols: tab.terminal.cols, rows: tab.terminal.rows });
                tab.ws?.send(cipher.encrypt(textEncoder.encode(resizePayload)) as any);
              }
            } catch (err) {
              tab.terminal.writeln(`\r\n\x1b[1;31m🚨 密码学握手被拒绝: ${err}\x1b[0m`);
              tab.ws?.close();
            }
            return;
          }

          try {
            dataToWrite = cipher.decrypt(rawBytes);
          } catch (err) {
            tab.decryptFailures++;
            console.error("解密失败", err);
            // Noise 传输层一旦 nonce 失序（MAC 校验失败）即永久失步：
            // 接收方 nonce 不再前进，此后所有帧必然解密失败，原连接不可恢复。
            // 连续多帧失败后必须重建会话（新握手 = 新密钥流），否则终端永远卡死。
            if (tab.decryptFailures >= DECRYPT_MAX_FAILURES) {
              reconnectTab(tab, '加密通道失序（连续解密失败）');
            }
          }
        } else {
          dataToWrite = event.data;
        }
      } 
      else {
        if (event.data instanceof ArrayBuffer) {
          dataToWrite = new Uint8Array(event.data);
        } else {
          dataToWrite = event.data;
        }
      }

      // ==================== 2. 🎯 数据拦截、清洗与终端渲染器 ====================
      if (dataToWrite !== null) {
        // 成功读到一帧（含心跳回包）：连接存活证据，刷新看门狗计数
        tab.lastReceivedAt = Date.now();
        tab.missedHeartbeats = 0;
        tab.decryptFailures = 0;

        let textCheck = '';
        if (dataToWrite instanceof Uint8Array) {
          textCheck = textDecoder.decode(dataToWrite);
        } else if (typeof dataToWrite === 'string') {
          textCheck = dataToWrite;
        }

        // 🔥 TUI 退出乱码防护：渲染前检测 mouse-off/alt-screen 复位序列，开启残余上报抑制窗口
        detectMouseOff(tab, textCheck);

        const cleanText = textCheck.replace(/\0/g, '').trim();

        // ==================== welcome 元数据帧 (agent 0.5.5+)：shell 类型上报与原生无痕确认 ====================
        // agent 在 PTY 输出前推送（WS 保序）；控制帧消费后不渲染进终端
        if (cleanText.startsWith('{')) {
          try {
            const frame = JSON.parse(cleanText);
            if (frame?.type === 'welcome') {
              tab.shellLabel = normalizeShellName(frame.shell) || undefined;
              tab.shellPath = typeof frame.path === 'string' && frame.path ? frame.path : undefined;
              tab.shellGuessed = false;
              tab.nativeIncognito = frame.incognito === true;
              if (tab.welcomeTimer) { clearTimeout(tab.welcomeTimer); tab.welcomeTimer = undefined; }
              // welcome 迟到确认原生无痕：取消尚未发出的旧版注入命令
              if (tab.legacyInjectTimer) { clearTimeout(tab.legacyInjectTimer); tab.legacyInjectTimer = undefined; }
              return;
            }
          } catch { /* 非 JSON 或解析失败，按普通 PTY 输出处理 */ }
        }

        if (cleanText.includes('"type"') && cleanText.includes('"heartbeat"')) {
          if (tab.lastHeartbeatSentAt > 0) {
            tab.latencyMs = Date.now() - tab.lastHeartbeatSentAt;
            tab.lastHeartbeatSentAt = 0;
          }
          return; 
        }

        const isHidden = !tab.isActive || isMinimized.value || !props.visible;
        if (isHidden) {
          tab.buffer.push(dataToWrite as any);
        } else {
          tab.terminal.write(dataToWrite);
        }

        // ==================== 3. 方案 B 核心：动态擦除注入拦截器 ====================
        const isReady = tab.useNoise ? tab.cipher?.isEstablished : (tab.connectionStatus === 'connected');
        if (isReady && !initCmdSent) {
          initCmdSent = true;

          // 🔥 无痕模式兜底：仅当节点开启无痕且 agent 未确认原生支持（旧版 agent，无 welcome 帧）时，
          // 才注入"不写历史到磁盘"的预命令。新 agent (0.5.5+) 的 welcome 帧先于首字节回显到达
          // （WS 保序），nativeIncognito 置位后本路径自然休眠
          if (tab.nodeData?.incognitoMode !== false && !tab.nativeIncognito) {
            tab.legacyInjectTimer = setTimeout(() => {
              tab.legacyInjectTimer = undefined;
              // welcome 帧迟到确认原生无痕：放弃注入
              if (tab.nativeIncognito) return;
              // 🔥 Windows (PowerShell) 与 Unix (Bash) 各自的兼容版无痕预命令：
              // - Unix: 重定向 HISTFILE=/dev/null + 用 printf 发送 ANSI 清除注入的命令行
              // - Windows: 用 Set-PSReadLineOption 禁止历史写入磁盘 + Clear-Host 清屏，避免 ANSI 擦除在换行时失效
              const initCmd = isWindows
                ? ' Set-PSReadLineOption -HistorySaveStyle SaveNothing;Clear-Host\r'
                : ' export HISTFILE=/dev/null; printf "%b" "\\033[A\\033[2K"\r';

              if (tab.ws && tab.ws.readyState === WebSocket.OPEN) {
                if (tab.useNoise && tab.cipher?.isEstablished) {
                  const encryptedCmd = tab.cipher.encrypt(textEncoder.encode(initCmd));
                  tab.ws.send(encryptedCmd as any);
                } else {
                  tab.ws.send(textEncoder.encode(initCmd));
                }
              }
            }, 50);
          }
        }
      }
    };
    
    tab.ws.onerror = () => {
      if (isStale()) return;
      clearConnectTimer();
      stopHeartbeat(tab);
      tab.connectionStatus = 'error';
      resetLocalMouseTracking(tab);
      tab.terminal.writeln('\x1b[1;31m✗ 连接错误\x1b[0m');
      // 🔒 主动关闭这条连接：error 后连接可能仍停在 OPEN，若不关，用户按回车会被当作普通输入
      //    发出去而非触发重连（状态显示"错误"但连接还活着）。关闭后 onclose 会把状态交还为
      //    disconnected，回车即可重连。用自定义码 4001 以免落入 onclose 的 1000/1008 特判分支。
      const ws = tab.ws;
      if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
        try { ws.close(4001, 'client-error'); } catch {}
      }
    };

    tab.ws.onclose = (ev: CloseEvent) => {
      // 🔒 过期连接的关闭事件一律忽略——否则旧连接收尾会把新连接的状态改成「已断开」，
      //    或在握手失败分支里基于新密钥状态再次触发密钥重试，形成连锁重连。
      if (isStale()) return;
      clearConnectTimer();
      stopHeartbeat(tab);
      tab.connectionStatus = 'disconnected';
      resetLocalMouseTracking(tab);
      // 连接已断：取消未触发的 welcome 超时推测与旧版无痕注入（重连时会重新开启）
      if (tab.welcomeTimer) { clearTimeout(tab.welcomeTimer); tab.welcomeTimer = undefined; }
      if (tab.legacyInjectTimer) { clearTimeout(tab.legacyInjectTimer); tab.legacyInjectTimer = undefined; }

      // 自动重连流程主动关闭的连接：提示已由 reconnectTab 打印，
      // 且不适用 1008/1000 特殊分支（那是对端拒绝，不是自愈关连接）
      if (tab.reconnecting) return;

      // 明文降级 token 被节点拒绝（1008）：若认证从未通过（未收到任何服务端数据），
      // 说明认证层面不可用，重连也不会自愈（密钥轮换场景走下方 Noise 1000 分支），
      // 停止自动重连避免循环；认证通过后的一般断开交给通用提示。
      if (ev.code === 1008 && !tab.useNoise && !tab.wsAuthVerified) {
        tab.terminal.writeln(`\r\n\x1b[1;31m✗ Token 认证被节点拒绝 (1008)，已停止自动重连。请确认节点密钥配置或 Agent 版本（面板仅支持 ≥ 0.4.8），或按 <Enter> 键手动重连。\x1b[0m`);
        return;
      }

      // agent 0.4.8 密钥轮换恢复：Noise 握手完成前被服务端 close 1000，
      // 多为节点已轮换 session_key / Noise 密钥 —— 重新拉取 baseinfo（connectWebSocket 内部
      // 会重跑 initTerminalClient2 取最新密钥）后自动重试一次。
      if (ev.code === 1000 && tab.useNoise && !tab.cipher?.isEstablished && !tab.keyRotationRetried) {
        tab.keyRotationRetried = true;
        tab.terminal.writeln(`\r\n\x1b[1;33m⚠️ 加密握手被节点拒绝 (1000)，可能是密钥已轮换，正在重新拉取节点密钥并重试...\x1b[0m`);
        connectWebSocket(tab);
        return;
      }

      tab.terminal.writeln('\r\n\x1b[1;31m✗ 连接已断开。按 <Enter> 键重新连接...\x1b[0m');
    };
  } catch (error) {
    // 🔒 拉配置 / 初始化加密阶段就失败了：同样只允许当前代次改写状态
    if (tab.connectEpoch !== epoch) return;
    if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
    // ✨ ✨ ✨ 完美修复：由于声明提升，现在 catch 块里能顺利调用并执行它了！
    stopHeartbeat(tab);
    tab.connectionStatus = 'error';
    resetLocalMouseTracking(tab);
    tab.terminal.writeln(`\r\n\x1b[1;31m✗ 连接失败: ${error}\x1b[0m`);
    tab.terminal.writeln('\x1b[1;33m按 <Enter> 键尝试重新连接...\x1b[0m');
  }
};

// ============ 工具栏功能 ============
// 📋 复制当前终端选区：TUI 接管鼠标时先按住 Shift（macOS Option）拖动框选；
//    自动写剪贴板失败（HTTP 非安全上下文/权限拒绝）则打开手动复制面板。
const copyTerminalSelection = async () => {
  const tab = activeTab.value;
  if (!tab) return;
  const text = tab.terminal.getSelection();
  if (!text) {
    showToast('请先选择文字：TUI 鼠标模式下按住 Shift 拖动（macOS 按住 Option）', 'info', 5000);
    return;
  }
  const ok = await copyTextToClipboard(text);
  if (ok) {
    showToast('已复制选区', 'success');
  } else {
    openCopyFallback(text);
  }
};

const clearTerminal = () => {
  // 🔥 必须判断 .value，因为 activeTab 作为 ref 对象本身永远为 true
  if (activeTab.value) {
    activeTab.value.terminal.clear();
  }
};

const exportLogs = () => {
  if (!activeTab.value) return;
  
  const buffer = [];
  // 💡 ✨【核心修复点】：由原本可见视口的 rows 改为 active.length，从而彻底击穿视口，遍历整条历史滚动轴
  const totalLines = activeTab.value.terminal.buffer.active.length;
  
  for (let i = 0; i < totalLines; i++) {
    const line = activeTab.value.terminal.buffer.active.getLine(i);
    if (line) {
      let lineText = '';
      for (let j = 0; j < line.length; j++) {
        lineText += line.getCell(j)?.getChars() || '';
      }
      // 去掉每行末尾多余的空白占位符（右侧 trimmer 清洗）
      buffer.push(lineText.trimEnd());
    }
  }
  
  const blob = new Blob([buffer.join('\n')], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `terminal-${props.nodeName}-${Date.now()}.log`;
  a.click();
  URL.revokeObjectURL(url);
};

const toggleSettings = () => {
  showSettings.value = !showSettings.value;
};

// 📚 命令库点击后把命令送进终端输入行：复用「粘贴」同一条切片串行通道
//    （明文/Noise 加密都在函数内处理，且不追加回车 → 只输入、不自动执行，回车由用户决定）
const insertCommandToTerminal = (text: string) => {
  const tab = activeTab.value;
  if (!tab) return;
  if (!tab.ws || tab.ws.readyState !== WebSocket.OPEN) {
    showToast('终端尚未连接，命令未输入；按 Enter 键重连后再试', 'error');
    return;
  }
  sendLargeTextInChunks(text, tab);
  tab.terminal.focus();
};

const toggleCmdLib = () => {
  showCmdLib.value = !showCmdLib.value;
  if (showCmdLib.value) showSettings.value = false;
};

const toggleFullscreen = () => {
  isFullscreen.value = !isFullscreen.value;
  
  // 🔹 延迟适配终端大小（等待 DOM 更新）
  nextTick(() => {
    activeTab.value?.fitAddon.fit();
  });
};

const handleClose = () => {
  // 关闭手动复制面板，避免下次打开终端残留旧内容
  copyFallbackVisible.value = false;
  copyFallbackText.value = '';
  // 关闭所有标签
  tabs.value.forEach(tab => {
    if (tab.ws) {
      tab.ws.close();
    }
    // 🔥 新增：释放 Noise 内存
    if (tab.cipher) {
      tab.cipher.destroy();
      tab.cipher = undefined;
    }
    tab.terminal.dispose();
  });
  tabs.value = [];
  activeTabId.value = '';
  
  emit('update:visible', false);
  emit('close');
};

// ============ 设置功能 ============
const updateFontSize = (size: number) => {
  settings.value.fontSize = size;
  tabs.value.forEach(tab => {
    tab.terminal.options.fontSize = size;
  });
  nextTick(() => {
    activeTab.value?.fitAddon.fit();
  });
};

const updateTheme = (theme: 'dark' | 'light') => {
  settings.value.theme = theme;
  localStorage.setItem('kisama_terminal_theme', theme);
  // DOM 渲染器下颜色由 .xterm-fg-N 的 CSS 类决定，
  // 已通过全局（非 scoped）样式在 .theme-light 下强制覆盖，
  // 因此只需更新终端主题，已有文字会自动随 CSS 变化，无需重建终端。
  const colors = TERMINAL_THEMES[theme];
  tabs.value.forEach(tab => {
    tab.terminal.options.theme = colors;
  });
};

// ============ 生命周期 ============
onMounted(() => {
  if (props.visible) {
    nextTick(() => {
      addTab();
    });
  }
});

onUnmounted(() => {
  // 清理所有 WebSocket 连接
  tabs.value.forEach(tab => {
    // 🔒 组件卸载：让代次失效并清掉各定时器，避免 WS 收尾回调触达已销毁的终端
    tab.connectEpoch = (tab.connectEpoch ?? 0) + 1;
    stopHeartbeat(tab as unknown as TerminalTab);
    if (tab.connectTimer) { clearTimeout(tab.connectTimer); tab.connectTimer = undefined; }
    if (tab.welcomeTimer) { clearTimeout(tab.welcomeTimer); tab.welcomeTimer = undefined; }
    if (tab.legacyInjectTimer) { clearTimeout(tab.legacyInjectTimer); tab.legacyInjectTimer = undefined; }
    if (tab.ws) {
      tab.ws.close();
    }
    // 🔥 新增：释放 Noise 内存
    if (tab.cipher) {
      tab.cipher.destroy();
      tab.cipher = undefined;
    }
    tab.terminal.dispose();
  });
});

// ============ 智能调度器 ============
// 🔥 1. 监听传入节点的变化
// 💡 按节点 id 浅监听即可：deep 会整棵遍历 AgentNode（含 baseinfo/密钥等大字段），
//    列表状态轮询每次回写都触发全量深比较，而回调实际只用 newNode.id
watch(() => props.node?.id, () => {
  const newNode = props.node;
  if (!newNode || !props.visible) return;

  if (isMinimized.value) {
    isMinimized.value = false;
    nextTick(() => { 
      // 🚀 新增：解除最小化时释放缓存
      if (activeTab.value && activeTab.value.buffer.length > 0) {
        activeTab.value.buffer.forEach(data => activeTab.value!.terminal.write(data));
        activeTab.value.buffer = [];
      }
      activeTab.value?.fitAddon.fit(); 
    });
  }

  const existingTab = tabs.value.find(t => t.nodeId === newNode.id);
  if (existingTab) {
    switchTab(existingTab.id);
  } else {
    addTab();
  }
});

// 🔥 2. 监听整个弹窗的显示/隐藏
watch(() => props.visible, (newVal) => {
  if (newVal) {
    isMinimized.value = false;
    nextTick(() => { 
      // 🚀 新增：弹窗唤醒时释放缓存
      if (activeTab.value && activeTab.value.buffer.length > 0) {
        activeTab.value.buffer.forEach(data => activeTab.value!.terminal.write(data));
        activeTab.value.buffer = [];
      }
      activeTab.value?.fitAddon.fit(); 
    });
    
    if (tabs.value.length === 0) {
      nextTick(() => { addTab(); });
    }
  }
});


// ============ 点击外部关闭设置面板 ============
const handleClickOutside = (event: MouseEvent) => {
  if (showSettings.value && settingsPanelRef.value && 
      !settingsPanelRef.value.contains(event.target as Node)) {
    showSettings.value = false;
  }
};

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
  // 🔹 视口自愈：窗口尺寸变化/旋屏/软键盘弹出时自动重新 fit 活动终端，
  //    修复手机上键盘弹出、旋屏后 xterm cols/rows 不刷新导致的错位
  window.addEventListener('resize', scheduleViewportFit);
  window.visualViewport?.addEventListener('resize', scheduleViewportFit);
});

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside);
  window.removeEventListener('resize', scheduleViewportFit);
  window.visualViewport?.removeEventListener('resize', scheduleViewportFit);
  if (fitRafId !== null) cancelAnimationFrame(fitRafId);
  // 🔹 清理悬浮窗拖拽监听
  document.removeEventListener('pointermove', onWidgetDragMove);
  document.removeEventListener('pointerup', onWidgetDragEnd);
  document.removeEventListener('pointercancel', onWidgetDragEnd);
});

// 🔹 rAF 合并同一帧内的多次 resize/visualViewport 事件，避免频繁 fit 抖动
let fitRafId: number | null = null;
const scheduleViewportFit = () => {
  if (fitRafId !== null) return;
  fitRafId = requestAnimationFrame(() => {
    fitRafId = null;
    if (isMinimized.value) return;
    activeTab.value?.fitAddon.fit();
  });
};

</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-show="visible && !isMinimized" class="terminal-modal" :class="{ fullscreen: isFullscreen, 'theme-light': settings.theme === 'light' }" ref="containerRef">
        <!-- 主容器 -->
        <div class="terminal-container">
          <!-- 顶部工具栏 -->
          <div class="toolbar">
            <!-- 左侧：标签页 -->
            <div class="toolbar-left">
              <div class="tabs" @dragover="onTabsDragOver" @drop="onTabsDrop">
                <div
                  v-for="tab in tabs"
                  :key="tab.id"
                  class="tab"
                  :class="{ active: tab.isActive, dragging: tab.id === dragTabId }"
                  draggable="true"
                  @click="switchTab(tab.id)"
                  @dragstart="onTabDragStart(tab.id, $event)"
                  @dragover="onTabDragOver(tab.id, $event)"
                  @drop.stop.prevent="onTabDrop"
                  @dragend="onTabDragEnd"
                >
                  <span class="tab-name">{{ tab.name }}</span>
                  <button class="tab-close" @click.stop="closeTab(tab.id, $event)">
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
                      <path d="M1 1L11 11M11 1L1 11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                    </svg>
                  </button>
                </div>
                <button class="tab-add" @click="addTab" title="新建标签">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path d="M7 1V13M1 7H13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                  </svg>
                </button>
              </div>
            </div>
            
            <!-- 右侧：工具按钮 -->
            <div class="toolbar-right">
              <!-- 连接状态 -->
              <div class="status-badge" :class="currentConnectionStatus">
                <span class="status-dot"></span>
                <span class="status-text" data-ai-id="ai-terminal2-status" :class="latencyClass">
                  {{ currentConnectionStatus === 'connected' ? 
                     (currentLatency === null ? '已连接' : `${currentLatency}ms`) : 
                     currentConnectionStatus === 'connecting' ? '连接中...' : 
                     currentConnectionStatus === 'error' ? '错误' : '未连接' }}
                </span>
              </div>
              
              <!-- Shell 类型 (agent welcome 帧上报，旧版 agent 回退系统推测) -->
              <div class="shell-type" :title="currentShellTooltip">
                {{ currentShellLabel }}
              </div>
              
              <!-- 字体大小选择 -->
              <div class="font-size-selector">
                <select 
                  :value="settings.fontSize" 
                  @change="updateFontSize(Number(($event.target as HTMLSelectElement).value))"
                  class="font-size-select"
                >
                  <option v-for="size in fontSizeOptions" :key="size" :value="size">
                    {{ size }}px
                  </option>
                </select>
              </div>
              
              <!-- 命令库 -->
              <button class="tool-btn" :class="{ active: showCmdLib }" data-ai-id="ai-terminal2-cmdlib-toggle" @click="toggleCmdLib" title="自定义命令库">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M9 1.5L3.5 9H7.5L7 14.5L12.5 7H8.5L9 1.5Z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>

              <!-- 复制选区（TUI 鼠标模式下 Shift/Option+拖动框选；自动复制失败时开手动复制面板） -->
              <button class="tool-btn" data-ai-id="ai-terminal2-copy" @click="copyTerminalSelection" title="复制选区（TUI 鼠标模式下按住 Shift 拖动选择；macOS 按住 Option）">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <rect x="4" y="3" width="8" height="11" rx="1.5" stroke="currentColor" stroke-width="1.4"/>
                  <path d="M6 3V2.5C6 2.22386 6.22386 2 6.5 2H9.5C9.77614 2 10 2.22386 10 2.5V3" stroke="currentColor" stroke-width="1.4"/>
                  <path d="M6 6.5H10M6 9H10M6 11.5H8.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
                </svg>
              </button>

              <!-- 清空日志 -->
              <button class="tool-btn" @click="clearTerminal" title="清空日志">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M2 4H14M5 4V2H11V4M3 4L4 14H12L13 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              
              <!-- 导出日志 -->
              <button class="tool-btn" @click="exportLogs" title="导出日志">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 1V11M8 1L4 5M8 1L12 5M2 11V13C2 13.5523 2.44772 14 3 14H13C13.5523 14 14 13.5523 14 13V11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              
              <!-- 设置 -->
              <div class="settings-wrapper" ref="settingsPanelRef">
                <button class="tool-btn" :class="{ active: showSettings }" @click="toggleSettings" title="设置">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M14 8C14 11.3137 11.3137 14 8 14C4.68629 14 2 11.3137 2 8C2 4.68629 4.68629 2 8 2C11.3137 2 14 4.68629 14 8Z" stroke="currentColor" stroke-width="1.5"/>
                    <circle cx="8" cy="8" r="2.5" fill="currentColor"/>
                  </svg>
                </button>
                
                <!-- 设置面板 -->
                <Transition name="dropdown">
                  <div v-if="showSettings" class="settings-panel">
                    <div class="settings-header">
                      <h3>终端设置</h3>
                    </div>
                    <div class="settings-content">
                      <div class="setting-item">
                        <span class="setting-label">节点</span>
                        <span class="setting-value">{{ nodeName }}</span>
                      </div>
                      <div class="setting-item">
                        <span class="setting-label">字体大小</span>
                        <span class="setting-value">{{ settings.fontSize }}px</span>
                      </div>
                      <div class="setting-item">
                        <span class="setting-label">主题</span>
                        <div class="theme-toggle">
                          <button
                            class="theme-btn"
                            :class="{ active: settings.theme === 'dark' }"
                            @click="updateTheme('dark')"
                            title="深色"
                          >🌙</button>
                          <button
                            class="theme-btn"
                            :class="{ active: settings.theme === 'light' }"
                            @click="updateTheme('light')"
                            title="浅色"
                          >☀️</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
              <!-- 🔹 新增：最小化按钮 -->
                <button class="tool-btn" @click="toggleMinimize" :title="isMinimized ? '还原终端' : '最小化'">
                <svg v-if="!isMinimized" width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M2 12H14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M4 12L12 4M12 12V4H4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <!-- 全屏 -->
              <button class="tool-btn" @click="toggleFullscreen" :title="isFullscreen ? '退出全屏' : '全屏'">
                <svg v-if="!isFullscreen" width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M3 7V3H7M13 7V3H9M3 9V13H7M13 9V13H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M9 3H13V7M3 3H7V7M3 13H7V9M13 13H9V9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              
              <!-- 关闭 -->
              <button class="tool-btn close-btn" data-ai-id="ai-terminal2-close" @click="handleClose" title="关闭">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M1 1L15 15M15 1L1 15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                </svg>
              </button>
            </div>
          </div>
          
          <!-- 终端主体区域 -->
          <div class="terminal-body">
            
            <!-- 终端容器 -->
            <div class="terminal-wrapper">
              <div 
                v-for="tab in tabs" 
                :key="tab.id"
                :id="`terminal-container-${tab.id}`"
                v-show="tab.isActive"
                class="terminal-content"
                style="height: 100%; width: 100%;"
              ></div>
            </div>

            <!-- 🖱 TUI 接管鼠标时的框选提示（xterm 内置 Shift 强制选择；macOS 已开启 Option） -->
            <div
              v-if="activeTab?.mouseModeActive"
              class="mouse-capture-hint"
              data-ai-id="ai-terminal2-mouse-hint"
              title="应用已接管鼠标，按住 Shift（macOS Option）拖动即可框选文字"
            >
              🖱 Shift/⌥ + 拖动选择文字
            </div>

            <!-- 📚 自定义命令库（右侧抽屉，移动端为底部抽屉） -->
            <TerminalCmdLibrary
              :visible="showCmdLib"
              :theme="settings.theme"
              @close="showCmdLib = false"
              @insert="insertCommandToTerminal"
            />
          </div>

          <!-- 📋 手动复制兜底面板：只读文本框供 HTTP 非安全上下文手动复制 -->
          <div
            v-if="copyFallbackVisible"
            class="terminal-copy-overlay"
            data-ai-id="ai-terminal2-copy-fallback"
            @click.self="closeCopyFallback"
            @keydown.esc.stop="closeCopyFallback"
          >
            <div class="terminal-copy-panel" role="dialog" aria-modal="true" aria-labelledby="terminal-copy-title">
              <div class="terminal-copy-header">
                <h3 id="terminal-copy-title">📋 手动复制</h3>
                <button class="terminal-copy-close" data-ai-id="ai-terminal2-copy-fallback-close" @click="closeCopyFallback" title="关闭">✕</button>
              </div>
              <p class="terminal-copy-hint">{{ copyFallbackHint }}</p>
              <textarea
                ref="copyFallbackTextarea"
                class="terminal-copy-textarea"
                data-ai-id="ai-terminal2-copy-fallback-text"
                readonly
                spellcheck="false"
                :value="copyFallbackText"
              ></textarea>
              <div class="terminal-copy-actions">
                <span class="terminal-copy-size">{{ copyFallbackText.length }} 字符</span>
                <button class="copy-action-btn" data-ai-id="ai-terminal2-copy-fallback-select" @click="selectCopyFallbackText">全选</button>
                <button class="copy-action-btn primary" data-ai-id="ai-terminal2-copy-fallback-retry" @click="retryCopyFallback">重试自动复制</button>
                <button class="copy-action-btn" data-ai-id="ai-terminal2-copy-fallback-done" @click="closeCopyFallback">关闭</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
     <!-- 2️⃣ 最小化悬浮组件 -->
        <Transition name="float">
            <div
              v-if="visible && isMinimized"
              ref="floatWidgetRef"
              class="terminal-float-widget"
              :class="{ 'theme-light': settings.theme === 'light', dragging: isDraggingWidget }"
              :style="{ left: widgetPos.left + 'px', bottom: widgetPos.bottom + 'px' }"
            >
            <div class="widget-header" @pointerdown="onWidgetDragStart" title="按住拖动">
                <div class="widget-title-row">
                <span class="widget-icon">️</span>
                <span class="widget-title">{{ nodeName }}</span>
                </div>
                <div class="widget-actions">
                <button class="widget-btn" @click="toggleMinimize" title="还原窗口">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path d="M2 10L10 2M10 10V2H2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                </button>
                <button class="widget-btn close" @click="handleClose" title="关闭终端">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path d="M2 2L12 12M12 2L2 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                    </svg>
                </button>
                </div>
            </div>
            <div class="widget-status">
                <span class="status-dot" :class="currentConnectionStatus"></span>
                <span>{{ currentConnectionStatus === 'connected' ? '已连接' : '连接中...' }}</span>
            </div>
            </div>
        </Transition>
  </Teleport>
</template>

<style scoped>
/* ============ 模态框动画 ============ */
.modal-enter-active,
.modal-leave-active {
  transition: opacity 0.3s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

.modal-enter-active .terminal-container,
.modal-leave-active .terminal-container {
  transition: transform 0.3s ease;
}

.modal-enter-from .terminal-container,
.modal-leave-to .terminal-container {
  transform: scale(0.95);
}

/* ============ 下拉动画 ============ */
.dropdown-enter-active,
.dropdown-leave-active {
  transition: all 0.2s ease;
}

.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-10px);
}

/* ============ 主容器 ============ */
.terminal-modal {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  /* 独立终端档位（--z-terminal）：盖过文件管理器/任务管理器/AI 命令/Argo 隧道等同级工作区弹窗，
     确认框/抽屉/AI 面板仍在其上 */
  z-index: var(--z-terminal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.terminal-modal.fullscreen {
  padding: 0;
}

.terminal-container {
  position: relative;
  width: 100%;
  max-width: 1400px;
  height: 80vh;
  height: 80dvh;
  min-height: 500px;
  background: #0d1117;
  border-radius: 12px;
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  z-index: 1;
}

.terminal-modal.fullscreen .terminal-container {
  max-width: 100%;
  height: 100vh;
  height: 100dvh;
  border-radius: 0;
}

/* ============ 工具栏 ============ */
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 12px;
  background: #161b22;
  border-bottom: 1px solid #30363d;
  gap: 12px;
}

.toolbar-left {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
}

.tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none;
}

.tabs::-webkit-scrollbar {
  display: none;
}

.tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: #21262d;
  border: 1px solid #30363d;
  border-bottom: none;
  border-radius: 6px 6px 0 0;
  color: #8b949e;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}

.tab:hover {
  background: #30363d;
  color: #c9d1d9;
}

.tab.active {
  background: #0d1117;
  border-color: #30363d;
  color: #c9d1d9;
}

/* 拖拽排序中的标签 */
.tab.dragging {
  opacity: 0.45;
}

.tab-name {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  background: transparent;
  border: none;
  border-radius: 3px;
  color: #8b949e;
  cursor: pointer;
  opacity: 0.7;
  transition: all 0.15s;
}

.tab-close:hover {
  background: rgba(255, 255, 255, 0.1);
  opacity: 1;
  color: #f85149;
}

.tab-add {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  background: transparent;
  border: 1px dashed #30363d;
  border-radius: 6px;
  color: #8b949e;
  cursor: pointer;
  transition: all 0.15s;
  margin-left: 4px;
}

.tab-add:hover {
  background: #21262d;
  border-color: #8b949e;
  color: #c9d1d9;
}

.toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* ============ 状态徽章 ============ */
.status-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  background: #21262d;
  border: 1px solid #30363d;
  border-radius: 20px;
  font-size: 12px;
  font-weight: 500;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #8b949e;
}

.status-badge.connected .status-dot {
  background: #3fb950;
  box-shadow: 0 0 0 2px rgba(63, 185, 80, 0.2);
}

.status-badge.connecting .status-dot {
  background: #d29922;
  animation: pulse 1.5s infinite;
}

.status-badge.error .status-dot {
  background: #f85149;
}

.status-badge.disconnected .status-dot {
  background: #8b949e;
}

/* ============ 延迟颜色 ============ */
.status-text.latency-good {
  color: #3fb950;
}

.status-text.latency-mid {
  color: #b8860b;
}

.status-text.latency-bad {
  color: #f85149;
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

/* ============ Shell 类型 ============ */
.shell-type {
  padding: 4px 10px;
  background: #21262d;
  border: 1px solid #30363d;
  border-radius: 4px;
  font-size: 12px;
  color: #8b949e;
}

/* ============ 字体大小选择 ============ */
.font-size-selector {
  position: relative;
}

.font-size-select {
  padding: 4px 8px;
  background: #21262d;
  border: 1px solid #30363d;
  border-radius: 4px;
  color: #c9d1d9;
  font-size: 12px;
  cursor: pointer;
  outline: none;
}

.font-size-select:hover {
  border-color: #8b949e;
}

/* ============ 工具按钮 ============ */
.tool-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  color: #8b949e;
  cursor: pointer;
  transition: all 0.15s;
}

.tool-btn:hover {
  background: #21262d;
  border-color: #30363d;
  color: #c9d1d9;
}

.tool-btn.active {
  background: #30363d;
  border-color: #8b949e;
  color: #c9d1d9;
}

.tool-btn.close-btn:hover {
  background: rgba(248, 81, 73, 0.1);
  border-color: rgba(248, 81, 73, 0.3);
  color: #f85149;
}

/* ============ 设置面板 ============ */
.settings-wrapper {
  position: relative;
}

.settings-panel {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: 240px;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
  z-index: var(--z-modal-base);
  overflow: hidden;
}

.settings-header {
  padding: 12px 16px;
  border-bottom: 1px solid #30363d;
}

.settings-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #c9d1d9;
}

.settings-content {
  padding: 12px 16px;
}

.setting-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid #21262d;
}

.setting-item:last-child {
  border-bottom: none;
}

.setting-label {
  font-size: 13px;
  color: #8b949e;
}

.setting-value {
  font-size: 13px;
  color: #c9d1d9;
  font-weight: 500;
}

/* ============ 终端主体 ============ */
.terminal-body {
  position: relative; /* 命令库抽屉的定位父级（覆盖在终端之上） */
  flex: 1;
  display: flex;
  overflow: hidden;
}

/* ============ 终端包装器 ============ */
.terminal-wrapper {
  flex: 1;
  padding: 12px;
  background: #0d1117;
  overflow: hidden;
}

.terminal-content {
  width: 100%;
  height: 100%;
}

/* ============ TUI 鼠标接管提示 ============ */
.mouse-capture-hint {
  position: absolute;
  right: 16px;
  bottom: 12px;
  z-index: 2;
  padding: 4px 8px;
  background: rgba(22, 27, 34, 0.88);
  border: 1px solid #30363d;
  border-radius: 6px;
  color: #8b949e;
  font-size: 11px;
  line-height: 1.4;
  pointer-events: none;
  user-select: none;
}

.theme-light .mouse-capture-hint {
  background: rgba(255, 255, 255, 0.92);
  border-color: #d0d7de;
  color: #656d76;
}

/* ============ 手动复制兜底面板 ============ */
.terminal-copy-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(1, 4, 9, 0.72);
  backdrop-filter: blur(2px);
}

.terminal-copy-panel {
  display: flex;
  flex-direction: column;
  width: min(760px, 100%);
  height: min(560px, 100%);
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.terminal-copy-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid #30363d;
}

.terminal-copy-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #c9d1d9;
}

.terminal-copy-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  background: transparent;
  border: none;
  border-radius: 5px;
  color: #8b949e;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.15s;
}

.terminal-copy-close:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #f85149;
}

.terminal-copy-hint {
  margin: 0;
  padding: 10px 16px;
  font-size: 12px;
  line-height: 1.6;
  color: #d29922;
  background: rgba(210, 153, 34, 0.08);
  border-bottom: 1px solid rgba(210, 153, 34, 0.2);
}

.terminal-copy-textarea {
  flex: 1;
  min-height: 0;
  margin: 12px 16px 0;
  padding: 10px 12px;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 6px;
  color: #c9d1d9;
  font-family: "JetBrains Mono", "Fira Code", Consolas, Menlo, Monaco, "Courier New", monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
  resize: vertical;
  outline: none;
}

.terminal-copy-textarea:focus {
  border-color: #58a6ff;
  box-shadow: 0 0 0 2px rgba(88, 166, 255, 0.2);
}

.terminal-copy-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
}

.terminal-copy-size {
  margin-right: auto;
  font-size: 12px;
  color: #8b949e;
}

.copy-action-btn {
  padding: 6px 12px;
  background: #21262d;
  border: 1px solid #30363d;
  border-radius: 6px;
  color: #c9d1d9;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: all 0.15s;
}

.copy-action-btn:hover {
  background: #30363d;
  border-color: #8b949e;
}

.copy-action-btn.primary {
  background: #238636;
  border-color: #2ea043;
  color: #ffffff;
}

.copy-action-btn.primary:hover {
  background: #2ea043;
}

.theme-light .terminal-copy-overlay {
  background: rgba(27, 31, 36, 0.35);
}

.theme-light .terminal-copy-panel {
  background: #ffffff;
  border-color: #d0d7de;
}

.theme-light .terminal-copy-header {
  border-bottom-color: #d0d7de;
}

.theme-light .terminal-copy-header h3 {
  color: #24292f;
}

.theme-light .terminal-copy-close {
  color: #656d76;
}

.theme-light .terminal-copy-close:hover {
  background: #f6f8fa;
  color: #cf222e;
}

.theme-light .terminal-copy-hint {
  color: #9a6700;
  background: #fff8c5;
  border-bottom-color: rgba(212, 167, 44, 0.4);
}

.theme-light .terminal-copy-textarea {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}

.theme-light .terminal-copy-size {
  color: #656d76;
}

.theme-light .copy-action-btn {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}

.theme-light .copy-action-btn:hover {
  background: #eaeef2;
}

.theme-light .copy-action-btn.primary {
  background: #1f883d;
  border-color: #1a7f37;
  color: #ffffff;
}

/* ============ 悬浮组件样式 ============ */
.terminal-float-widget {
  position: fixed;
  bottom: 24px;
  left: 24px; /* 🔹 默认显示在屏幕左下角 */
  width: 260px;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
  /* 最小化悬浮窗与回收站/通知中心入口同为悬浮件（--z-fab），不遮确认框与抽屉 */
  z-index: var(--z-fab);
  overflow: hidden;
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}

/* 🔹 拖拽中：禁用悬浮动画与文本选中 */
.terminal-float-widget.dragging {
  transform: none !important;
  user-select: none;
}

.terminal-float-widget:hover {
  transform: translateY(-2px);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.6);
  border-color: #58a6ff;
}

.widget-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 12px;
  background: #0d1117;
  border-bottom: 1px solid #30363d;
  cursor: grab; /* 🔹 提示可拖动 */
  user-select: none;
  /* 📱 触屏拖拽把手：阻止触摸滚动/双击缩放，让 pointermove 连续触发 */
  touch-action: none;
}

.terminal-float-widget.dragging .widget-header {
  cursor: grabbing;
}

.widget-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.widget-icon { font-size: 14px; }
.widget-title {
  font-size: 13px;
  font-weight: 600;
  color: #c9d1d9;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.widget-actions {
  display: flex;
  gap: 4px;
}

.widget-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: #8b949e;
  cursor: pointer;
  transition: all 0.15s;
}

.widget-btn:hover {
  background: #21262d;
  color: #c9d1d9;
}

.widget-btn.close:hover {
  background: rgba(248, 81, 73, 0.15);
  color: #f85149;
}

.widget-status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  font-size: 12px;
  color: #8b949e;
  background: #161b22;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #8b949e;
}
.status-dot.connected { background: #3fb950; box-shadow: 0 0 0 2px rgba(63, 185, 80, 0.2); }
.status-dot.connecting { background: #d29922; animation: pulse 1.5s infinite; }

/* ============ 过渡动画 ============ */
.float-enter-active,
.float-leave-active {
  transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
}

.float-enter-from,
.float-leave-to {
  opacity: 0;
  transform: scale(0.9) translateY(10px);
}

/* ============ 主题切换按钮 ============ */
.theme-toggle {
  display: flex;
  gap: 4px;
}
.theme-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 24px;
  border: 1px solid #30363d;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  transition: all 0.15s;
  opacity: 0.5;
}
.theme-btn.active {
  opacity: 1;
  background: #21262d;
  border-color: #58a6ff;
}
.theme-btn:hover {
  opacity: 1;
}

/* ============ 浅色主题覆盖 ============ */
.theme-light .terminal-container {
  background: #ffffff;
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.15);
}
.theme-light .toolbar {
  background: #f6f8fa;
  border-bottom-color: #d0d7de;
}
.theme-light .tab {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #656d76;
}
.theme-light .tab:hover {
  background: #eaeef2;
  color: #24292f;
}
.theme-light .tab.active {
  background: #ffffff;
  border-color: #d0d7de;
  color: #24292f;
}
.theme-light .tab-add {
  border-color: #d0d7de;
  color: #656d76;
}
.theme-light .tab-add:hover {
  background: #f6f8fa;
  border-color: #656d76;
  color: #24292f;
}
.theme-light .tab-close:hover {
  background: rgba(0, 0, 0, 0.06);
  color: #cf222e;
}
.theme-light .toolbar-right .status-badge {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}
.theme-light .status-text.latency-good {
  color: #1a7f37;
}
.theme-light .status-text.latency-mid {
  color: #9a6700;
}
.theme-light .status-text.latency-bad {
  color: #cf222e;
}
.theme-light .toolbar-right .shell-type {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #656d76;
}
.theme-light .font-size-select {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}
.theme-light .tool-btn {
  color: #656d76;
}
.theme-light .tool-btn:hover {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}
.theme-light .tool-btn.active {
  background: #eaeef2;
  border-color: #656d76;
  color: #24292f;
}
.theme-light .tool-btn.close-btn:hover {
  background: rgba(207, 34, 46, 0.08);
  border-color: rgba(207, 34, 46, 0.2);
  color: #cf222e;
}
.theme-light .terminal-wrapper {
  background: #ffffff;
}
.theme-light .settings-panel {
  background: #ffffff;
  border-color: #d0d7de;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.15);
}
.theme-light .settings-header {
  border-bottom-color: #d0d7de;
}
.theme-light .settings-header h3 {
  color: #24292f;
}
.theme-light .setting-item {
  border-bottom-color: #f6f8fa;
}
.theme-light .setting-label {
  color: #656d76;
}
.theme-light .setting-value {
  color: #24292f;
}
.theme-light .theme-btn {
  border-color: #d0d7de;
}
.theme-light .theme-btn.active {
  background: #f6f8fa;
  border-color: #0969da;
}
.theme-light .terminal-float-widget {
  background: #ffffff;
  border-color: #d0d7de;
}
.theme-light .widget-header {
  background: #f6f8fa;
  border-bottom-color: #d0d7de;
}
.theme-light .widget-title {
  color: #24292f;
}
.theme-light .widget-btn:hover {
  background: #f6f8fa;
  color: #24292f;
}
.theme-light .widget-status {
  background: #f6f8fa;
  color: #656d76;
}

/* ============ 响应式 ============ */
@media (max-width: 768px) {
  .terminal-modal {
    padding: 0;
  }
  
  .terminal-container {
    position: relative;
    width: 100%;
    max-width: 1400px;  /* 🔹 默认最大宽度 */
    height: 80vh;        /* 🔹 默认高度 80vh */
    height: 80dvh;       /* 📱 dvh：随浏览器工具栏/软键盘收缩 */
    min-height: 0;       /* 📱 手机横屏/键盘弹出时矮视口不再撑破 */
    background: #0d1117;
    border-radius: 12px;
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    z-index: 1;
    }
    /* 🔹 全屏模式：占满整个视口 */
    .terminal-modal.fullscreen .terminal-container {
    max-width: 100%;     /* 🔹 移除最大宽度限制 */
    width: 100%;         /* 🔹 宽度 100% */
    height: 100vh;       /* 🔹 高度 100vh（整个视口） */
    height: 100dvh;      /* 📱 dvh 兼容软键盘 */
    min-height: 100vh;   /* 🔹 最小高度 100vh */
    min-height: 100dvh;  /* 📱 dvh 兼容软键盘 */
    border-radius: 0;    /* 🔹 移除圆角 */
    }

    /* 🔹 可选：如果希望全屏时保留顶部工具栏高度 */
    .terminal-modal.fullscreen .terminal-body {
    height: calc(100vh - 48px);  /* 减去工具栏高度 */
    height: calc(100dvh - 48px); /* 📱 dvh 兼容软键盘 */
    }

  .toolbar {
    flex-wrap: wrap;
  }
  
  .tabs {
    flex: 1;
  }
  
  .toolbar-right {
    width: 100%;
    justify-content: flex-end;
    margin-top: 8px;
  }

  /* 移动端没有 Shift/Option 修饰键，隐藏桌面框选提示 */
  .mouse-capture-hint {
    display: none;
  }

  .terminal-copy-overlay {
    padding: 12px;
  }

  .terminal-copy-header {
    padding: 10px 12px;
  }

  .terminal-copy-hint {
    padding: 8px 12px;
    font-size: 11px;
  }

  .terminal-copy-textarea {
    margin: 10px 12px 0;
    padding: 8px 10px;
    font-size: 12px;
  }

  .terminal-copy-actions {
    flex-wrap: wrap;
    gap: 6px;
    padding: 10px 12px;
  }

  .terminal-copy-size {
    width: 100%;
    margin-right: 0;
  }

  .copy-action-btn {
    flex: 1;
    min-width: 84px;
  }
}
</style>

<!-- 浅色模式：强制覆盖 xterm DOM 渲染器的 ANSI 前景色（.xterm-fg-N 由 xterm 内部样式表注入，需非 scoped 全局覆盖） -->
<style>
.terminal-modal.theme-light .xterm-fg-1 { color: #cf222e !important; }
.terminal-modal.theme-light .xterm-fg-2 { color: #116329 !important; }
.terminal-modal.theme-light .xterm-fg-3 { color: #7c4a03 !important; }
.terminal-modal.theme-light .xterm-fg-4 { color: #0969da !important; }
.terminal-modal.theme-light .xterm-fg-5 { color: #8250df !important; }
.terminal-modal.theme-light .xterm-fg-6 { color: #0550ae !important; }
.terminal-modal.theme-light .xterm-fg-9 { color: #a40e26 !important; }
.terminal-modal.theme-light .xterm-fg-10 { color: #1a7f37 !important; }
.terminal-modal.theme-light .xterm-fg-11 { color: #9a6700 !important; }
.terminal-modal.theme-light .xterm-fg-12 { color: #0550ae !important; }
.terminal-modal.theme-light .xterm-fg-13 { color: #8250df !important; }
.terminal-modal.theme-light .xterm-fg-14 { color: #0550ae !important; }
.terminal-modal.theme-light .xterm-fg-15 { color: #24292e !important; }

/* ============ 终端滚动条配色（xterm-viewport 默认黑色滚动条，需全局覆盖） ============ */
/* 浅色主题：浅灰滚动条，与整体风格一致 */
.terminal-modal.theme-light .xterm-viewport {
  color-scheme: light;
  background-color: #f8f9fa !important;
}
.terminal-modal.theme-light .xterm-viewport::-webkit-scrollbar {
  width: 10px;
}
.terminal-modal.theme-light .xterm-viewport::-webkit-scrollbar-track {
  background: #f0f2f5;
}
.terminal-modal.theme-light .xterm-viewport::-webkit-scrollbar-thumb {
  background: #c9d1d9;
  border-radius: 6px;
  border: 2px solid #f0f2f5;
}
.terminal-modal.theme-light .xterm-viewport::-webkit-scrollbar-thumb:hover {
  background: #b0bac4;
}
.terminal-modal.theme-light .xterm-viewport {
  scrollbar-width: thin;
  scrollbar-color: #c9d1d9 #f0f2f5;
}

/* 深色主题：显式声明深色滚动条，避免跟随系统亮色模式时突兀 */
.terminal-modal:not(.theme-light) .xterm-viewport {
  color-scheme: dark;
}
.terminal-modal:not(.theme-light) .xterm-viewport::-webkit-scrollbar {
  width: 10px;
}
.terminal-modal:not(.theme-light) .xterm-viewport::-webkit-scrollbar-track {
  background: #0d1117;
}
.terminal-modal:not(.theme-light) .xterm-viewport::-webkit-scrollbar-thumb {
  background: #30363d;
  border-radius: 6px;
  border: 2px solid #0d1117;
}
.terminal-modal:not(.theme-light) .xterm-viewport::-webkit-scrollbar-thumb:hover {
  background: #484f58;
}
.terminal-modal:not(.theme-light) .xterm-viewport {
  scrollbar-width: thin;
  scrollbar-color: #30363d #0d1117;
}
</style>