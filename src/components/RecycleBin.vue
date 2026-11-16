<!-- src/components/RecycleBin.vue -->
<template>
  <!-- 悬浮层容器：pointer-events:none 不阻挡主页交互，与 AI 助手同为独立悬浮组件 -->
  <div class="rb-layer">
    <!-- 悬挂在屏幕右缘的展开按钮：回收站为空时隐藏入口 -->
    <button v-if="recycledNodes.length" class="rb-fab" data-ai-id="ai-recycle-fab" title="回收站（冻结的节点）" @click="open">
      <span class="rb-fab-icon">🗄️</span>
      <span class="rb-fab-badge">{{ recycledNodes.length }}</span>
    </button>
  </div>

  <Teleport to="body">
    <Transition name="rb-fade">
      <div v-if="visible" class="rb-overlay" @click.self="close"></div>
    </Transition>

    <Transition name="rb-slide">
      <aside v-if="visible" class="rb-drawer" role="dialog" aria-label="节点回收站">
        <div class="rb-header">
          <h3>🗄️ 节点回收站</h3>
          <div class="rb-header-actions">
            <button
              v-if="recycledNodes.length"
              class="btn icon"
              data-ai-id="ai-recycle-clear"
              title="清空回收站"
              @click="showEmptyConfirm = true"
            >🗑️</button>
            <button class="btn icon" data-ai-id="ai-recycle-close" title="关闭" @click="close">×</button>
          </div>
        </div>

        <div class="rb-body">
          <p class="rb-hint">
            冻结的节点不会触发任何后台任务（同步 / 脚本维护），随时可以恢复。
          </p>

          <input
            v-if="recycledNodes.length"
            v-model="searchQuery"
            type="text"
            class="rb-search"
            data-ai-id="ai-recycle-search"
            placeholder="🔍 搜索节点名 / 域名..."
          />

          <div v-if="!recycledNodes.length" class="rb-empty">回收站是空的</div>
          <div v-else-if="!filteredNodes.length" class="rb-empty">没有匹配的节点</div>

          <ul v-else class="rb-list">
            <li v-for="(node, i) in filteredNodes" :key="node.id" class="rb-item"
                :data-ai-item="String(i)" :data-ai-label="node.name">
              <span class="rb-item-icon">🧊</span>
              <span class="rb-item-main">
                <span class="rb-item-name">{{ node.name }}</span>
                <span class="rb-item-domain">{{ node.domain }}</span>
                <span class="rb-item-time">{{ formatTime(node.deletedAt) }} 冻结</span>
              </span>
              <span class="rb-item-actions">
                <button class="btn secondary rb-restore" data-ai-id="ai-recycle-restore" title="恢复到节点列表" @click="handleRestore(node)">♻️ 恢复</button>
                <button class="rb-item-delete" data-ai-id="ai-recycle-purge" title="彻底删除" @click="confirmPurge(node)">🗑</button>
              </span>
            </li>
          </ul>
        </div>
      </aside>
    </Transition>

    <DialogModal
      v-model="showPurgeConfirm"
      title="彻底删除节点"
      confirm-text="彻底删除"
      @confirm="handlePurge"
    >
      <p>确定要彻底删除节点「{{ purgeTarget?.name }}」吗？此操作不可恢复。</p>
    </DialogModal>

    <DialogModal
      v-model="showEmptyConfirm"
      title="清空回收站"
      confirm-text="清空"
      @confirm="handleEmpty"
    >
      <p>确定要清空回收站吗？其中 {{ recycledNodes.length }} 个节点将被彻底删除，此操作不可恢复。</p>
    </DialogModal>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useEscClose } from '../composables/useEscClose';
import { useRecycleBin, type RecycledNode } from '../composables/useRecycleBin';
import { useNodes } from '../composables/useNodes';
import { useToast } from '../composables/useToast';
import DialogModal from './DialogModal.vue';

const { recycledNodes, takeFromRecycleBin, purgeFromRecycleBin, emptyRecycleBin } = useRecycleBin();
const { restoreNode } = useNodes();
const { showToast } = useToast();

const visible = ref(false);
const showPurgeConfirm = ref(false);
const showEmptyConfirm = ref(false);
const purgeTarget = ref<RecycledNode | null>(null);
const searchQuery = ref('');

// 文字筛选：按节点名 / 域名模糊匹配（大小写不敏感），仅影响列表展示不动存储
const filteredNodes = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return recycledNodes.value;
  return recycledNodes.value.filter(n =>
    n.name.toLowerCase().includes(q) || (n.domain || '').toLowerCase().includes(q)
  );
});

const open = () => { visible.value = true; };
const close = () => { visible.value = false; };

const handleRestore = (node: RecycledNode) => {
  const taken = takeFromRecycleBin(node.id);
  if (!taken) return;
  if (restoreNode(taken)) {
    showToast(`节点「${taken.name}」已恢复`, 'success');
  } else {
    showToast(`节点「${taken.name}」已存在于列表中，已仅移除冻结副本`, 'info');
  }
};

const confirmPurge = (node: RecycledNode) => {
  purgeTarget.value = node;
  showPurgeConfirm.value = true;
};

const handlePurge = () => {
  // DialogModal 的确认按钮不会自动关闭弹窗，必须显式收起
  showPurgeConfirm.value = false;
  if (!purgeTarget.value) return;
  purgeFromRecycleBin(purgeTarget.value.id);
  showToast(`节点「${purgeTarget.value.name}」已彻底删除`, 'success');
  purgeTarget.value = null;
};

const handleEmpty = () => {
  showEmptyConfirm.value = false;
  emptyRecycleBin();
  showToast('回收站已清空', 'success');
};

useEscClose(visible, close);

watch(visible, val => {
  if (!val) {
    // 抽屉收起时顺带收起可能残留的确认弹窗、重置搜索
    showPurgeConfirm.value = false;
    showEmptyConfirm.value = false;
    searchQuery.value = '';
  }
});

const formatTime = (time: number) => {
  const d = new Date(time);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
};
</script>

<style scoped>
.rb-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: var(--z-fab);
}

.rb-fab {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 12px 8px 12px 6px;
  border: 1px solid var(--border);
  border-right: none;
  border-radius: 10px 0 0 10px;
  background: var(--card);
  color: var(--text);
  cursor: pointer;
  box-shadow: var(--shadow-lg);
  line-height: 1;
  pointer-events: auto;
}

.rb-fab:hover {
  background: var(--surface-2);
}

.rb-fab-icon {
  font-size: 18px;
}

.rb-fab-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 9px;
  background: var(--danger);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}

.rb-overlay {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.4);
  z-index: var(--z-drawer);
}

.rb-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 360px;
  max-width: 90vw;
  background: var(--card);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
  z-index: calc(var(--z-drawer) + 1);
  display: flex;
  flex-direction: column;
}

.rb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}

.rb-header h3 {
  margin: 0;
  font-size: 16px;
  color: var(--text-strong);
}

.rb-header-actions {
  display: flex;
  gap: 6px;
}

.rb-body {
  flex: 1;
  overflow-y: auto;
  padding: 12px 16px 16px;
}

.rb-hint {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}

.rb-search {
  width: 100%;
  box-sizing: border-box;
  margin: 0 0 12px;
  padding: 8px 10px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
  font-size: 13px;
  outline: none;
  transition: border-color 0.15s ease;
}

.rb-search:focus {
  border-color: var(--primary);
}

.rb-search::placeholder {
  color: var(--muted);
}

.rb-empty {
  font-size: 13px;
  color: var(--muted);
  padding: 10px;
  text-align: center;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
}

.rb-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rb-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 13px;
  color: var(--text);
}

.rb-item-icon {
  flex-shrink: 0;
  line-height: 1.5;
}

.rb-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.rb-item-name {
  font-weight: 600;
  color: var(--text-strong);
  word-break: break-word;
}

.rb-item-domain {
  word-break: break-all;
  color: var(--muted);
}

.rb-item-time {
  font-size: 11px;
  color: var(--muted);
}

.rb-item-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
}

.rb-restore {
  font-size: 12px;
  padding: 4px 8px;
}

.rb-item-delete {
  flex-shrink: 0;
  border: none;
  background: none;
  cursor: pointer;
  font-size: 13px;
  opacity: 0.45;
  padding: 2px;
  line-height: 1.5;
}

.rb-item-delete:hover {
  opacity: 1;
}

/* 过渡动画 */
.rb-fade-enter-active,
.rb-fade-leave-active {
  transition: opacity 0.2s ease;
}

.rb-fade-enter-from,
.rb-fade-leave-to {
  opacity: 0;
}

.rb-slide-enter-active,
.rb-slide-leave-active {
  transition: transform 0.25s ease;
}

.rb-slide-enter-from,
.rb-slide-leave-to {
  transform: translateX(100%);
}
</style>
