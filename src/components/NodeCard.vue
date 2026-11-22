<script setup lang="ts">
import { computed, inject, ref, watch, nextTick, onMounted, onBeforeUnmount, type Ref } from 'vue';
import type { AgentNode } from '../types';
import { hoveredNode, showPreview, isPersistent } from '../composables/usePreview';
// 📱 触屏设备禁用 hover 悬浮预览（tap 会误触且无法 hover 离开）
import { isTouch } from '../composables/useViewport';
import {
  isPhpNode, isLegacyAgent, hasAiAutomation, hasArgoTunnel, hasHubRelay,
  formatRelativeTime, getOsIcon, formatArch, getShortStatus,
  getNodeTypeTag, formatMarksTooltip
} from '../lib/node-meta';

const handleMouseEnter = () => {
  if (isTouch.value) return;
  if (showPreview.value) {
    hoveredNode.value = props.node;
  }
};

const handleMouseLeave = () => {
  if (!isPersistent.value) {
    hoveredNode.value = null;
  }
};

const props = defineProps<{
  node: AgentNode;
  /** 🚩 国旗状态映射（NodeList 层统一探测后下发，本组件只读不请求） */
  flagStatuses?: Record<string, string>;
}>();

// 💡 ✨【优雅闭环】：直接跨级 Inject 拿到响应式状态锁，100% 免疫中转层污染
const updatingNodeIds = inject<Ref<Set<string>>>('updatingNodeIds');

const emit = defineEmits<{
  (e: 'refresh', id: string): void;
  (e: 'edit', id: string): void;
  (e: 'delete', id: string): void;
  (e: 'terminal', id: string): void;
  (e: 'files', id: string): void;
  (e: 'tasks', id: string): void;
  (e: 'ai-prompt', id: string): void;
  (e: 'argo-tunnel', id: string): void;
  (e: 'full-terminal', id: string): void;
  (e: 'update-agent', id: string): void;
}>();

// 🚩 国旗状态：读 NodeList 统一下发的映射，缺省 UNKNOWN（与原单卡探测初值一致）
const flagStatus = computed(() => props.flagStatuses?.[props.node.id] || 'UNKNOWN');

const displayIpv6 = computed(() => {
  const ipv6 = props.node.baseinfo?.ipv6;
  if (!ipv6) return "None";
  const lower = ipv6.toLowerCase();
  if (lower.startsWith('fe') || lower.startsWith('fd') || lower.startsWith('fc')) {
    return "None";
  }
  return ipv6;
});

// 🏷 主机能力标记（baseinfo.marks，agent 0.6.0+）：卡片与表格统一在名称后放单枚身份胶囊
// （pterodactyl > kvm > root 取最优先一枚）；全量能力明细收进胶囊 hover title 与悬浮预览能力行
const nodeTypeTag = computed(() => getNodeTypeTag(props.node));
const marksTooltip = computed(() => formatMarksTooltip(props.node));

// ===== 📱 功能按钮溢出收纳 =====
// 卡片宽度不足以平铺全部功能按钮时，放不下的收进「更多」菜单，避免按钮溢出卡片边界。
// 按钮宽度由 CSS 固定（桌面 32px / 触屏 40px），无需逐个测量，只需测容器可用宽度。
const footerRef = ref<HTMLElement | null>(null);
const adminRef = ref<HTMLElement | null>(null);
const fitCount = ref(0);          // 前 N 个功能按钮直接显示，其余进「更多」
const moreOpen = ref(false);

// 功能按钮稳定顺序（与模板出现顺序一致；条件按钮按节点状态动态增减）
const featureSeq = computed<string[]>(() => {
  const seq = ['terminal'];
  if (!isPhpNode(props.node)) seq.push('full-terminal');
  seq.push('files');
  if (!isPhpNode(props.node)) seq.push('tasks');
  if (hasAiAutomation(props.node)) seq.push('ai');
  // 🌐 隧道/中继弹窗入口：内网映射（argo）或 Hub 中继（0.6.6+）任一可用即显示，弹窗内分 tab
  if (hasArgoTunnel(props.node) || hasHubRelay(props.node)) seq.push('argo');
  seq.push('update');
  return seq;
});

const hiddenFeatures = computed(() => new Set(featureSeq.value.slice(fitCount.value)));

const measureFit = () => {
  const footer = footerRef.value;
  const admin = adminRef.value;
  if (!footer || !admin) return;
  const btnW = isTouch.value ? 40 : 32;
  const gap = 4;
  // 可用宽度 = 卡片脚部宽度 - 管理按钮组 - 组间距
  const available = footer.clientWidth - admin.offsetWidth - 8;
  const n = featureSeq.value.length;
  // 全部放得下就不需要「更多」
  if (n * btnW + (n - 1) * gap <= available) {
    fitCount.value = n;
    return;
  }
  // 逐个装填，始终为「更多」按钮预留一个位置
  const moreW = btnW + gap;
  let k = 0;
  let acc = 0;
  while (k < n) {
    const need = k === 0 ? btnW : btnW + gap;
    if (acc + need + moreW > available) break;
    acc += need;
    k++;
  }
  fitCount.value = k;
};

let fitObs: ResizeObserver | null = null;
onMounted(() => {
  nextTick(measureFit);
  if (typeof ResizeObserver !== 'undefined' && footerRef.value) {
    fitObs = new ResizeObserver(measureFit);
    fitObs.observe(footerRef.value);
  }
});
onBeforeUnmount(() => {
  fitObs?.disconnect();
  document.removeEventListener('click', closeMoreMenu);
  document.removeEventListener('keydown', onMoreKeydown);
});
// 节点状态变化导致按钮增减（版本门控/ updating 态）或触屏切换（32↔40px）时重算
// 💡 featureSeq computed 每次返回新数组（引用必变），改为按拼接内容比较：
//    节点状态轮询回写任意字段都会重算 computed，按引用比较会每次触发 measureFit 强制布局
watch([() => featureSeq.value.join('|'), isTouch], () => nextTick(measureFit));

// 「更多」菜单开合：外点 / Esc 关闭
const closeMoreMenu = () => { moreOpen.value = false; };
const onMoreKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Escape') closeMoreMenu();
};
const toggleMoreMenu = () => {
  moreOpen.value = !moreOpen.value;
  if (moreOpen.value) {
    // 延迟挂接，避免打开菜单的这次点击冒泡到 document 立即自关
    setTimeout(() => {
      document.addEventListener('click', closeMoreMenu);
      document.addEventListener('keydown', onMoreKeydown);
    }, 0);
  } else {
    document.removeEventListener('click', closeMoreMenu);
    document.removeEventListener('keydown', onMoreKeydown);
  }
};
</script>

<template>
  <div
    class="node-card"
    :data-ai-node="node.name"
    @mouseenter="handleMouseEnter"
    @mouseleave="handleMouseLeave"
  >
    <div class="card-header">
      <div class="identity">
        <span class="ip-flag" :title="node.baseinfo?.ipv4 || '未获取到 IP'">
          <span v-if="flagStatus === 'LOCAL'">🏠</span>
          <span v-else-if="flagStatus === 'ERROR'">🚫</span>
          <span v-else-if="flagStatus === 'UNKNOWN'">🌍</span>
          <img v-else-if="flagStatus" :src="`https://flagcdn.com/w20/${flagStatus.toLowerCase()}.png`" :alt="flagStatus" />
          <span v-else>🌍</span>
        </span>
        <h3 :title="node.name">{{ node.name }}</h3>
        <!-- 旧版 agent 提示角标：该代际协议已停止支持，节点无法连接，仅作手动升级指引 -->
        <span
          v-if="isLegacyAgent(node)"
          class="legacy-agent-chip"
          title="旧版 Agent（≤0.4.7）：面板 0.6.0 起已停止支持且无法连接，请手动升级 Agent 至 0.4.8 以上"
        >旧版</span>
        <!-- 🏷 marks 身份胶囊（塞主机名后、与旧版角标同位，紧凑单枚不换行；hover 为全量能力说明） -->
        <span
          v-if="nodeTypeTag"
          class="mark-chip"
          :class="`mark-${nodeTypeTag.key}`"
          :title="marksTooltip"
        >{{ nodeTypeTag.icon ? nodeTypeTag.icon + ' ' + nodeTypeTag.label : nodeTypeTag.label }}</span>
        <span class="domain-badge" :title="node.resolvedUrl ? `${node.domain} → ${node.resolvedUrl}` : node.domain">{{ node.domain }}</span>
      </div>
      <div class="status-chip" :class="node.status">
        <span class="pulse" :class="node.status"></span>
        {{ getShortStatus(node.status) }}
      </div>
    </div>

    <div class="info-block">
      <div class="info-row">
        <span class="info-item truncate-os" :title="node.baseinfo?.os || '未知系统'">
          {{ getOsIcon(node.baseinfo?.os) }} {{ node.baseinfo?.os || '未知系统' }}
        </span>
        <span class="divider">|</span>
        <span class="info-item" title="CPU架构">
          ⚙️ {{ formatArch(node.baseinfo?.arch) }}
        </span>
        <span class="divider">|</span>
        <span class="info-item meta-time" title="最后连接时间">
          🕒 {{ node.lastConnected ? formatRelativeTime(node.lastConnected) : '未连接' }}
        </span>
      </div>
      <div class="info-row ip-row">
        <span class="info-item" title="IPv4">
          🌐 
          <template v-if="node.baseinfo?.ipv4 && node.ipType">
            <span v-if="node.ipType === 'isp'" style="color: #15803d; font-weight: bold; margin-right: 6px;">[ISP]</span>
            <span v-else-if="node.ipType === 'business'" style="color: #f59e0b; font-weight: bold; margin-right: 6px;">[BIZ]</span>
            <span v-else-if="node.ipType === 'hosting'" style="color: #ef4444; font-weight: bold; margin-right: 6px;">[HOST]</span>
          </template>
          
          {{ node.baseinfo?.ipv4 || '无 IPv4' }}
        </span>
        <span class="divider">|</span>
        <span class="info-item truncate-ipv6" :title="node.baseinfo?.ipv6 || 'None'">
          {{ displayIpv6 }}
        </span>
      </div>
    </div>

    <div class="card-footer" ref="footerRef">
      <!-- 💡 功能操作组：宽度不足时放不下的按钮收进「更多」菜单（见 measureFit） -->
      <div class="feature-actions">
        <!-- 基础终端与文件管理，全语言通用保持保留 -->
        <button v-if="!hiddenFeatures.has('terminal')" class="feature-btn" data-ai-id="ai-nodecard-terminal" title="终端" @click="$emit('terminal', node.id)">🖥️</button>

        <!-- 💡 ✨【核心修改点 1】：全功能终端按钮，若为 PHP 探针节点则直接隐藏 -->
        <button
          v-if="!isPhpNode(node) && !hiddenFeatures.has('full-terminal')"
          class="feature-btn"
          data-ai-id="ai-nodecard-full-terminal"
          title="全功能终端"
          @click="$emit('full-terminal', node.id)"
        >
          ✨
        </button>

        <button v-if="!hiddenFeatures.has('files')" class="feature-btn" data-ai-id="ai-nodecard-files" title="文件" @click="$emit('files', node.id)">📁</button>

        <!-- 💡 ✨【核心修改点 2】：计划任务管理按钮，若为 PHP 探针节点则直接隐藏 -->
        <button
          v-if="!isPhpNode(node) && !hiddenFeatures.has('tasks')"
          class="feature-btn"
          data-ai-id="ai-nodecard-tasks"
          title="任务"
          @click="$emit('tasks', node.id)"
        >
          📋
        </button>

        <!-- 💡 ✨【核心新增】：AI 自动化授权按钮，仅当代理版本 >= 0.4.3 时显示 -->
        <button
          v-if="hasAiAutomation(node) && !hiddenFeatures.has('ai')"
          class="feature-btn ai-prompt-btn"
          data-ai-id="ai-nodecard-ai"
          title="AI 自动化"
          @click="$emit('ai-prompt', node.id)"
        >
          🤖
        </button>

        <!-- 💡 🌐 隧道/中继入口按钮：内网映射（>=0.4.5 非 GO）或 Hub 中继（0.6.6+ py/js/java）任一可用即显示，弹窗内分 tab -->
        <button
          v-if="(hasArgoTunnel(node) || hasHubRelay(node)) && !hiddenFeatures.has('argo')"
          class="feature-btn argo-tunnel-btn"
          data-ai-id="ai-nodecard-argo"
          title="内网映射 / Hub 中继"
          @click="$emit('argo-tunnel', node.id)"
        >
          🌐
        </button>

        <button
          v-if="!hiddenFeatures.has('update')"
          class="feature-btn update-patch-btn"
          data-ai-id="ai-nodecard-update"
          :disabled="updatingNodeIds?.has(node.id)"
          @click.stop="$emit('update-agent', node.id)"
          title="在线全自动热更新代理端 (Agent)"
        >
          {{ updatingNodeIds?.has(node.id) ? '⏳' : '⬆️' }}
        </button>

        <!-- 📱 「更多」收纳菜单：菜单项带文字标签（触屏无 tooltip），锚点用独立 -menu 后缀避免与主按钮重复 -->
        <div v-if="hiddenFeatures.size > 0" class="more-wrap">
          <button
            class="feature-btn more-btn"
            data-ai-id="ai-nodecard-more"
            :class="{ active: moreOpen }"
            title="更多操作"
            @click.stop="toggleMoreMenu"
          >⋯</button>
          <div v-if="moreOpen" class="more-menu">
            <button v-if="hiddenFeatures.has('terminal')" class="more-item" data-ai-id="ai-nodecard-menu-terminal" @click="moreOpen = false; $emit('terminal', node.id)"><span class="mi-icon">🖥️</span>终端</button>
            <button v-if="hiddenFeatures.has('full-terminal')" class="more-item" data-ai-id="ai-nodecard-menu-full-terminal" @click="moreOpen = false; $emit('full-terminal', node.id)"><span class="mi-icon">✨</span>全功能终端</button>
            <button v-if="hiddenFeatures.has('files')" class="more-item" data-ai-id="ai-nodecard-menu-files" @click="moreOpen = false; $emit('files', node.id)"><span class="mi-icon">📁</span>文件管理</button>
            <button v-if="hiddenFeatures.has('tasks')" class="more-item" data-ai-id="ai-nodecard-menu-tasks" @click="moreOpen = false; $emit('tasks', node.id)"><span class="mi-icon">📋</span>计划任务</button>
            <button v-if="hiddenFeatures.has('ai')" class="more-item" data-ai-id="ai-nodecard-menu-ai" @click="moreOpen = false; $emit('ai-prompt', node.id)"><span class="mi-icon">🤖</span>AI 自动化</button>
            <button v-if="hiddenFeatures.has('argo')" class="more-item" data-ai-id="ai-nodecard-menu-argo" @click="moreOpen = false; $emit('argo-tunnel', node.id)"><span class="mi-icon">🌐</span>内网映射 / Hub 中继</button>
            <button v-if="hiddenFeatures.has('update')" class="more-item" data-ai-id="ai-nodecard-menu-update" :disabled="updatingNodeIds?.has(node.id)" @click="moreOpen = false; $emit('update-agent', node.id)"><span class="mi-icon">{{ updatingNodeIds?.has(node.id) ? '⏳' : '⬆️' }}</span>更新代理</button>
          </div>
        </div>
      </div>

      <div class="admin-actions" ref="adminRef">
        <button class="action-btn" data-ai-id="ai-nodecard-refresh" @click="$emit('refresh', node.id)" :disabled="node.status === 'syncing'" title="刷新">🔄</button>
        <button class="action-btn" data-ai-id="ai-nodecard-edit" @click="$emit('edit', node.id)" title="编辑">✏️</button>
        <button class="action-btn danger" data-ai-id="ai-nodecard-delete" @click="$emit('delete', node.id)" title="删除">🗑️</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.node-card {
  background: var(--card);
  border-radius: 14px;
  padding: 14px 16px;
  box-shadow: var(--shadow);
  border: 1px solid var(--border);
  transition: all 0.2s ease;
  display: flex;
  flex-direction: column;
  gap: 12px; 
  min-width: 0; 
}

.node-card:hover {
  box-shadow: 0 14px 28px -10px rgba(59, 130, 246, 0.22), var(--shadow-lg);
  border-color: rgba(59, 130, 246, 0.45);
  transform: translateY(-4px);
}

/* Header */
.card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.identity {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.identity h3 {
  font-size: 1.15rem;
  font-weight: 600;
  margin: 0;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  max-width: 6em;
}
.ip-flag {
  font-size: 1.2rem;
  flex-shrink: 0;
}
.ip-flag img {
  width: 20px;
  height: auto;
  border-radius: 2px;
}
.domain-badge {
  font-size: 0.75rem;
  font-family: monospace;
  background: var(--surface-3);
  padding: 2px 8px;
  border-radius: 4px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1;
}

.status-chip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--muted);
  flex-shrink: 0;
}
.status-chip.online { background: var(--chip-online-bg); border-color: var(--chip-online-border); color: var(--chip-online-text); }

/* 旧版 agent 提示角标（节点名称后，不换行）：该代际协议已停止支持、无法连接 */
.legacy-agent-chip {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 0.7rem;
  font-weight: 600;
  background: var(--surface-3);
  border: 1px dashed var(--border-strong, var(--border));
  color: var(--muted);
  cursor: help;
}
.status-chip.offline { background: var(--chip-offline-bg); border-color: var(--chip-offline-border); color: var(--chip-offline-text); }
.status-chip.syncing { background: var(--chip-syncing-bg); border-color: var(--chip-syncing-border); color: var(--chip-syncing-text); }
.status-chip.error { background: var(--chip-error-bg); border-color: var(--chip-error-border); color: var(--chip-error-text); }
.pulse { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.pulse.online { animation: pulse-green 1.5s infinite; }
.pulse.offline { animation: pulse-red 2.5s infinite; }
.pulse.syncing { animation: pulse-blue 1.2s infinite; }
.pulse.error { animation: pulse-red 1s infinite; }
@keyframes pulse-green {
  0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.4); }
  70% { box-shadow: 0 0 0 6px rgba(16, 185, 129, 0); }
  100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
}
@keyframes pulse-red {
  0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.35); }
  70% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0); }
  100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
}
@keyframes pulse-blue {
  0% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.4); }
  70% { box-shadow: 0 0 0 6px rgba(59, 130, 246, 0); }
  100% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0); }
}

/* 🏷 marks 身份胶囊（基类在 App.vue 全局）：序数跟在旧版角标后，永不收缩保证头部单行不换行（溢出由域名/主机名截断兜底） */
.identity .mark-chip {
  flex-shrink: 0;
  font-size: 0.65rem;
  padding: 1px 6px;
  border-radius: 4px;
}

/* 中间独立信息区 */
.info-block {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px; 
}
.info-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.8rem;
  color: var(--text-soft);
  min-width: 0;
}
.info-item {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  flex-shrink: 0;
}
.truncate-os {
  display: block; /* 覆盖 .info-item 的 flex：text-overflow 需要块级容器才能出省略号 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 0 1 auto;
  min-width: 0; /* 默认按内容展示，行宽不足时才收缩出省略号，其余项不会被挤掉 */
}
.meta-time {
  color: var(--muted);
  font-weight: 500;
}
.divider { color: var(--border-strong); font-size: 0.7rem; flex-shrink: 0; }
.ip-row {
  font-family: monospace;
  color: var(--text-strong);
}
.truncate-ipv6 {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Footer 布局 */
.card-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.feature-actions { display: flex; gap: 4px; }
.feature-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;  
  height: 32px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  cursor: pointer;
  transition: all 0.15s;
  flex-shrink: 0;
}
.feature-btn:hover:not(:disabled) {
  background: var(--btn-bg);
  border-color: var(--primary);
}
/* 📱 触屏设备：图标按钮放大到 40px 触控目标 */
@media (pointer: coarse) {
  .feature-btn {
    width: 40px;
    height: 40px;
  }
}
/* 对齐高亮更新色调 */
.feature-btn.update-patch-btn:hover:not(:disabled) {
  border-color: #059669;
  background: var(--hover-tint-green);
}
.feature-btn.ai-prompt-btn:hover:not(:disabled) {
  border-color: #7c3aed;
  background: var(--hover-tint-purple);
}
.feature-btn.argo-tunnel-btn:hover:not(:disabled) {
  border-color: #0d9488;
  background: var(--hover-tint-teal);
}
.feature-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 📱 「更多」收纳菜单：从按钮上方弹出（footer 在卡片底部，向上不遮下一张卡） */
.more-wrap { position: relative; flex-shrink: 0; }
.more-btn.active {
  background: var(--btn-bg);
  border-color: var(--primary);
}
.more-menu {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  min-width: 168px;
  background: var(--card);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  box-shadow: var(--shadow-lg);
  padding: 6px;
  display: flex;
  flex-direction: column;
  z-index: 40;
}
.more-item {
  display: flex;
  align-items: center;
  gap: 10px;
  border: none;
  background: transparent;
  color: var(--text-soft);
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 0.9rem;
  cursor: pointer;
  text-align: left;
  white-space: nowrap;
  transition: background 0.15s;
}
.more-item:hover:not(:disabled) { background: var(--surface-3); color: var(--text); }
.more-item:disabled { opacity: 0.45; cursor: not-allowed; }
.mi-icon { font-size: 1rem; flex-shrink: 0; }

.admin-actions { display: flex; gap: 4px; }
.action-btn {
  background: transparent;
  border: 1px solid transparent;
  width: 32px;
  height: 32px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1rem;
  cursor: pointer;
  color: var(--muted);
  transition: all 0.15s;
  flex-shrink: 0;
}
.action-btn:hover:not(:disabled) {
  background: var(--surface-3);
  border-color: var(--border);
  color: var(--text);
}
.action-btn.danger:hover {
  background: var(--hover-tint-red);
  color: var(--danger);
  border-color: var(--chip-offline-border);
}
.action-btn:disabled { opacity: 0.4; cursor: not-allowed; }
/* 📱 触屏：管理按钮同步 40px 触控目标（溢出计算已按此宽度预留） */
@media (pointer: coarse) {
  .action-btn {
    width: 40px;
    height: 40px;
  }
}
</style>