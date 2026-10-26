<!-- src/components/TerminalCmdLibrary.vue -->
<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { scheduleConfigSync } from '../lib/config-sync-scheduler';
import { useConfirm } from '../composables/useConfirm';
import { isMobile, useKeyboardInset } from '../composables/useViewport';

interface CmdItem {
  id: string;
  name: string;
  cmd: string;
}
interface CmdGroup {
  id: string;
  name: string;
  items: CmdItem[];
}

const props = defineProps<{
  visible: boolean;
  theme: 'dark' | 'light';
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'insert', text: string): void;
}>();

// 命令库是用户配置资产：存 localStorage 后即被导出包 extraStorage 无损收录、
// 随 WebDAV 云同步漫游；每次落盘都要 scheduleConfigSync 触发变更上云
const STORAGE_KEY = 'kisama_terminal_commands';

const uid = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const groups = ref<CmdGroup[]>([]);
const activeGroupId = ref('');
const editMode = ref(false);

const activeGroup = computed(() => groups.value.find(g => g.id === activeGroupId.value));

// 只接受结构完整的条目，脏数据/旧格式直接丢弃，避免渲染期报错
const normalize = (input: unknown): CmdGroup[] => {
  const list = Array.isArray(input) ? input : (input as any)?.groups;
  if (!Array.isArray(list)) return [];
  return list
    .filter((g: any) => g && typeof g.name === 'string')
    .map((g: any) => ({
      id: typeof g.id === 'string' && g.id ? g.id : uid(),
      name: g.name,
      items: (Array.isArray(g.items) ? g.items : [])
        .filter((c: any) => c && typeof c.cmd === 'string' && c.cmd)
        .map((c: any) => ({
          id: typeof c.id === 'string' && c.id ? c.id : uid(),
          name: typeof c.name === 'string' && c.name ? c.name : c.cmd.slice(0, 24),
          cmd: c.cmd,
        })),
    }));
};

const load = () => {
  let parsed: unknown = [];
  try {
    parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    parsed = [];
  }
  groups.value = normalize(parsed);
  if (!groups.value.some(g => g.id === activeGroupId.value)) {
    activeGroupId.value = groups.value[0]?.id || '';
  }
};

const save = () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(groups.value));
  scheduleConfigSync('terminal-cmd-library');
};

// ============ 分组 ============
const creatingGroup = ref(false);
const newGroupName = ref('');
const renamingId = ref('');
const renameValue = ref('');

const submitNewGroup = () => {
  const name = newGroupName.value.trim();
  if (!name) {
    creatingGroup.value = false;
    return;
  }
  const group: CmdGroup = { id: uid(), name, items: [] };
  groups.value.push(group);
  activeGroupId.value = group.id;
  newGroupName.value = '';
  creatingGroup.value = false;
  save();
};

const startRenameGroup = (group: CmdGroup) => {
  renamingId.value = group.id;
  renameValue.value = group.name;
};

const submitRenameGroup = () => {
  const group = groups.value.find(g => g.id === renamingId.value);
  const name = renameValue.value.trim();
  if (group && name) group.name = name;
  renamingId.value = '';
  save();
};

const removeGroup = async (group: CmdGroup) => {
  const { confirmDialog } = useConfirm();
  const ok = await confirmDialog({
    title: '删除分组',
    message: `删除分组「${group.name}」及其 ${group.items.length} 条命令？`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  const index = groups.value.findIndex(g => g.id === group.id);
  if (index === -1) return;
  groups.value.splice(index, 1);
  if (activeGroupId.value === group.id) {
    activeGroupId.value = groups.value[Math.max(index - 1, 0)]?.id || '';
  }
  save();
};

// ============ 命令编辑表单 ============
const form = reactive({ open: false, editId: '', name: '', cmd: '', groupId: '' });

const closeForm = () => {
  form.open = false;
  form.editId = '';
  form.name = '';
  form.cmd = '';
};

const openAdd = () => {
  if (!activeGroup.value) return;
  form.editId = '';
  form.name = '';
  form.cmd = '';
  form.groupId = activeGroup.value.id;
  form.open = true;
};

const openEdit = (item: CmdItem) => {
  form.editId = item.id;
  form.name = item.name;
  form.cmd = item.cmd;
  form.groupId = activeGroup.value?.id || '';
  form.open = true;
};

const submitForm = () => {
  const cmd = form.cmd.trim();
  if (!cmd) return;
  const target = groups.value.find(g => g.id === form.groupId) || activeGroup.value;
  if (!target) return;
  const name = form.name.trim() || cmd.split('\n')[0].slice(0, 24);

  if (form.editId) {
    // 换分组时先摘出原组再放入目标组
    for (const g of groups.value) {
      const i = g.items.findIndex(c => c.id === form.editId);
      if (i !== -1) g.items.splice(i, 1);
    }
    target.items.push({ id: form.editId, name, cmd });
  } else {
    target.items.push({ id: uid(), name, cmd });
  }
  closeForm();
  save();
};

const removeItem = (item: CmdItem) => {
  const group = activeGroup.value;
  if (!group) return;
  const i = group.items.findIndex(c => c.id === item.id);
  if (i !== -1) group.items.splice(i, 1);
  save();
};

const useCommand = (item: CmdItem) => {
  emit('insert', item.cmd);
};

// ============ 移动端软键盘避让 ============
const keyboard = useKeyboardInset();
const sheetStyle = computed(() => {
  if (!isMobile.value || !keyboard.active.value) return {};
  const inset = Math.max(0, window.innerHeight - keyboard.visualHeight.value);
  return {
    bottom: `${inset}px`,
    height: `min(58%, ${Math.max(200, Math.round(keyboard.visualHeight.value * 0.6))}px)`,
  };
});

// 每次打开重新读取：云同步可能在后台换回他机维护的命令库
watch(() => props.visible, (val) => {
  if (!val) return;
  load();
  editMode.value = false;
  closeForm();
  renamingId.value = '';
  creatingGroup.value = false;
});

load();
</script>

<template>
  <Transition name="cmd-drawer">
    <aside
      v-if="visible"
      class="cmd-library"
      :class="{ 'theme-light': theme === 'light' }"
      :style="sheetStyle"
      data-ai-id="ai-terminal2-cmdlib"
    >
      <div class="lib-header">
        <h3>命令库</h3>
        <div class="lib-actions">
          <button
            class="lib-btn"
            :class="{ active: editMode }"
            data-ai-id="ai-terminal2-cmdlib-edit"
            title="编辑分组与命令"
            @click="editMode = !editMode"
          >{{ editMode ? '完成' : '编辑' }}</button>
          <button class="lib-btn icon" data-ai-id="ai-terminal2-cmdlib-close" title="关闭" @click="emit('close')">✕</button>
        </div>
      </div>

      <div class="groups-bar" data-ai-id="ai-terminal2-cmdlib-groups">
        <template v-for="group in groups" :key="group.id">
          <input
            v-if="renamingId === group.id"
            v-model="renameValue"
            class="group-rename"
            data-ai-id="ai-terminal2-cmdlib-group-rename"
            @keyup.enter="submitRenameGroup"
            @blur="submitRenameGroup"
          >
          <button
            v-else
            class="group-chip"
            :class="{ active: group.id === activeGroupId }"
            @click="activeGroupId = group.id"
          >
            <span class="group-name">{{ group.name }}</span>
            <span class="group-count">{{ group.items.length }}</span>
            <span v-if="editMode" class="group-tools">
              <span class="tool-mini" title="重命名分组" @click.stop="startRenameGroup(group)">✎</span>
              <span class="tool-mini del" title="删除分组" @click.stop="removeGroup(group)">🗑</span>
            </span>
          </button>
        </template>
        <input
          v-if="creatingGroup"
          v-model="newGroupName"
          class="group-rename"
          data-ai-id="ai-terminal2-cmdlib-group-new"
          placeholder="分组名称"
          @keyup.enter="submitNewGroup"
          @blur="submitNewGroup"
        >
        <button
          v-else-if="editMode || groups.length === 0"
          class="group-chip add"
          data-ai-id="ai-terminal2-cmdlib-add-group"
          title="新建分组"
          @click="creatingGroup = true"
        >＋ 分组</button>
      </div>

      <div class="cmd-list" data-ai-id="ai-terminal2-cmdlib-list">
        <div v-if="!activeGroup" class="lib-empty">
          {{ groups.length ? '点击「＋ 分组」创建分组' : '还没有分组，先新建一个分组' }}
        </div>
        <div v-else-if="!activeGroup.items.length" class="lib-empty">该分组暂无命令</div>
        <template v-else>
          <button
            v-for="(item, idx) in activeGroup.items"
            :key="item.id"
            class="cmd-item"
            :data-ai-item="String(idx)"
            :data-ai-label="item.name"
            :title="item.cmd"
            @click="useCommand(item)"
          >
            <span class="cmd-body">
              <span class="cmd-name">{{ item.name }}</span>
              <code class="cmd-text">{{ item.cmd }}</code>
            </span>
            <span v-if="editMode" class="cmd-tools">
              <span class="tool-mini" title="编辑命令" data-ai-id="ai-terminal2-cmdlib-item-edit" @click.stop="openEdit(item)">✎</span>
              <span class="tool-mini del" title="删除命令" data-ai-id="ai-terminal2-cmdlib-item-del" @click.stop="removeItem(item)">🗑</span>
            </span>
          </button>
        </template>
      </div>

      <div v-if="form.open" class="cmd-form" data-ai-id="ai-terminal2-cmdlib-form">
        <input v-model="form.name" class="form-input" data-ai-id="ai-terminal2-cmdlib-name" placeholder="名称（可留空）" maxlength="40">
        <textarea
          v-model="form.cmd"
          class="form-input cmd-input"
          data-ai-id="ai-terminal2-cmdlib-cmd"
          rows="3"
          placeholder="命令内容，如：df -h"
        ></textarea>
        <select v-if="groups.length > 1" v-model="form.groupId" class="form-input" data-ai-id="ai-terminal2-cmdlib-group-select">
          <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
        </select>
        <div class="form-actions">
          <button class="lib-btn primary" data-ai-id="ai-terminal2-cmdlib-save" @click="submitForm">{{ form.editId ? '保存' : '添加' }}</button>
          <button class="lib-btn" data-ai-id="ai-terminal2-cmdlib-cancel" @click="closeForm">取消</button>
        </div>
      </div>

      <div v-else class="lib-footer">
        <button
          class="lib-btn primary wide"
          data-ai-id="ai-terminal2-cmdlib-add-cmd"
          :disabled="!activeGroup"
          @click="openAdd"
        >＋ 新增命令</button>
      </div>
    </aside>
  </Transition>
</template>

<style scoped>
.cmd-library {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 320px;
  display: flex;
  flex-direction: column;
  background: #161b22;
  border-left: 1px solid #30363d;
  box-shadow: -10px 0 30px rgba(0, 0, 0, 0.45);
  z-index: 30;
}

.lib-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid #30363d;
}

.lib-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #c9d1d9;
}

.lib-actions {
  display: flex;
  gap: 6px;
}

.lib-btn {
  padding: 4px 10px;
  background: transparent;
  border: 1px solid #30363d;
  border-radius: 6px;
  color: #8b949e;
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.lib-btn:hover:not(:disabled) {
  background: #21262d;
  color: #c9d1d9;
}

.lib-btn.active,
.lib-btn.primary {
  background: rgba(17, 165, 157, 0.15);
  border-color: #11a59d;
  color: #11a59d;
}

.lib-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.lib-btn.icon {
  padding: 4px 8px;
}

.groups-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  overflow-x: auto;
  scrollbar-width: none;
  border-bottom: 1px solid #21262d;
  white-space: nowrap;
}

.groups-bar::-webkit-scrollbar {
  display: none;
}

.group-chip {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 4px 8px;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 999px;
  color: #8b949e;
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.group-chip.add {
  border-style: dashed;
}

.group-chip.active {
  border-color: #11a59d;
  color: #c9d1d9;
}

.group-count {
  padding: 0 5px;
  border-radius: 999px;
  background: #21262d;
  font-size: 11px;
}

.group-tools {
  display: flex;
  gap: 2px;
}

.group-rename {
  flex: 0 0 auto;
  width: 120px;
  padding: 4px 8px;
  background: #0d1117;
  border: 1px solid #11a59d;
  border-radius: 6px;
  color: #c9d1d9;
  font-size: 12px;
}

.cmd-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.lib-empty {
  padding: 24px 8px;
  color: #6e7681;
  font-size: 13px;
  text-align: center;
}

.cmd-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 8px;
  color: #c9d1d9;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.cmd-item:hover {
  border-color: #11a59d;
}

.cmd-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.cmd-name {
  font-size: 13px;
  font-weight: 500;
}

.cmd-text {
  font-family: 'JetBrains Mono', Consolas, Menlo, monospace;
  font-size: 12px;
  color: #8b949e;
  white-space: pre;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cmd-tools {
  display: flex;
  gap: 2px;
  flex: 0 0 auto;
}

.tool-mini {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 4px;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: #8b949e;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.tool-mini:hover {
  background: #21262d;
  color: #c9d1d9;
}

.tool-mini.del:hover {
  color: #f85149;
}

.cmd-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-top: 1px solid #30363d;
  background: #12161c;
}

.form-input {
  width: 100%;
  padding: 6px 8px;
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 6px;
  color: #c9d1d9;
  font-size: 13px;
  font-family: inherit;
}

.form-input:focus {
  outline: none;
  border-color: #11a59d;
}

.cmd-input {
  resize: vertical;
  font-family: 'JetBrains Mono', Consolas, Menlo, monospace;
}

.form-actions {
  display: flex;
  gap: 6px;
}

.lib-footer {
  padding: 10px 12px;
  border-top: 1px solid #30363d;
}

.wide {
  width: 100%;
  padding: 7px 10px;
}

/* ============ 抽屉动画 ============ */
.cmd-drawer-enter-active,
.cmd-drawer-leave-active {
  transition: transform 0.18s ease, opacity 0.18s ease;
}

.cmd-drawer-enter-from,
.cmd-drawer-leave-to {
  transform: translateX(16px);
  opacity: 0;
}

/* ============ 浅色主题 ============ */
.theme-light {
  background: #ffffff;
  border-left-color: #d0d7de;
  box-shadow: -10px 0 30px rgba(0, 0, 0, 0.12);
}

.theme-light .lib-header {
  border-bottom-color: #d0d7de;
}

.theme-light .lib-header h3,
.theme-light .cmd-name,
.theme-light .group-chip.active {
  color: #24292f;
}

.theme-light .lib-btn {
  border-color: #d0d7de;
  color: #656d76;
}

.theme-light .lib-btn:hover:not(:disabled) {
  background: #f6f8fa;
  color: #24292f;
}

.theme-light .lib-btn.active,
.theme-light .lib-btn.primary {
  background: rgba(9, 105, 218, 0.08);
  border-color: #0969da;
  color: #0969da;
}

.theme-light .groups-bar {
  border-bottom-color: #f6f8fa;
}

.theme-light .group-chip,
.theme-light .cmd-item,
.theme-light .form-input {
  background: #f6f8fa;
  border-color: #d0d7de;
  color: #24292f;
}

.theme-light .group-chip {
  color: #656d76;
}

.theme-light .group-count {
  background: #eaeef2;
}

.theme-light .group-rename:focus,
.theme-light .form-input:focus {
  border-color: #0969da;
}

.theme-light .cmd-text,
.theme-light .lib-empty {
  color: #656d76;
}

.theme-light .cmd-item:hover {
  border-color: #0969da;
}

.theme-light .tool-mini {
  color: #656d76;
}

.theme-light .tool-mini:hover {
  background: #eaeef2;
  color: #24292f;
}

.theme-light .cmd-form,
.theme-light .lib-footer {
  background: #f6f8fa;
  border-top-color: #d0d7de;
}

/* ============ 移动端：底部抽屉 ============ */
@media (max-width: 768px) {
  .cmd-library {
    top: auto;
    left: 0;
    right: 0;
    width: auto;
    height: 58%;
    border-left: none;
    border-top: 1px solid #30363d;
    border-radius: 12px 12px 0 0;
    box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.45);
  }

  .cmd-drawer-enter-from,
  .cmd-drawer-leave-to {
    transform: translateY(16px);
  }

  .cmd-text {
    white-space: normal;
    word-break: break-all;
  }

  /* 触屏可点按尺寸：芯片与按钮抬高，编辑态的 ✎/🗑 加大命中区 */
  .lib-btn,
  .group-chip {
    min-height: 30px;
  }

  .tool-mini {
    padding: 5px 7px;
    font-size: 14px;
  }
}
</style>
