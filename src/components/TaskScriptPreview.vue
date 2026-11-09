<script setup lang="ts">
// 📄 任务脚本预览：列表里只显示前 3 行，超出部分点「展开」看全文。
//
// 为什么需要它：模板生成的脚本动辄上百行，整段铺在列表里既撑爆行高、也让列表完全失去可扫读性。
// 设计取舍：
//  - 折叠时按**逻辑行**截断（不是按字符数）：模板脚本前 3 行基本就是 shebang + 任务名 + 生成时间，
//    足以辨认「这是什么脚本」，比按字数截断更有信息量；
//  - 展开/收起是纯前端状态，不回写任务、不触发保存，也不影响编辑框里的真实内容；
//  - 展开后限高 + 内部滚动，长脚本不会把整页顶走。
import { computed, ref } from 'vue'
import { countScriptLines, hiddenScriptLines, needsExpand, splitScriptLines } from '../lib/task-script'
import { stripTaskMetaLine } from '../lib/task-tasks'

const props = withDefaults(defineProps<{
  text: string
  /** 折叠时显示的行数 */
  lines?: number
}>(), {
  lines: 3
})

const expanded = ref(false)

// 🪪 agent 0.6.2 任务元数据行（kisama-task: id=... updated=...）是面板↔agent 的内部身份约定，
//    不属于用户可读脚本——所有预览路径在此统一剥掉（编辑框的剥行在各组件的编辑入口单独处理）
const display = computed(() => stripTaskMetaLine(props.text))

const totalLines = computed(() => countScriptLines(display.value))
const canExpand = computed(() => needsExpand(display.value, props.lines))
const hiddenCount = computed(() => hiddenScriptLines(display.value, props.lines))

const visibleLines = computed(() =>
  expanded.value
    ? splitScriptLines(display.value).slice(0, totalLines.value)
    : splitScriptLines(display.value).slice(0, props.lines))

function toggle() {
  expanded.value = !expanded.value
}
</script>

<template>
  <div class="task-cmd-wrap">
    <pre class="task-cmd" :class="{ expanded }">{{ visibleLines.join('\n') }}</pre>
    <button
      v-if="canExpand"
      class="task-cmd-toggle"
      :title="expanded ? '收起，只显示前几行' : `展开查看全部 ${totalLines} 行`"
      @click.stop="toggle"
    >
      {{ expanded ? '🔼 收起' : `🔽 展开（还有 ${hiddenCount} 行）` }}
    </button>
  </div>
</template>

<style scoped>
.task-cmd-wrap {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
}
.task-cmd {
  margin: 0;
  font-family: monospace;
  font-size: 0.85rem;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text);
  width: 100%;
  min-width: 0;
}
/* 展开后限高并可内部滚动：长脚本不把整页顶走 */
.task-cmd.expanded {
  max-height: 320px;
  overflow-y: auto;
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
  box-sizing: border-box;
}
.task-cmd-toggle {
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  font-size: 0.74rem;
  color: var(--primary);
  line-height: 1.4;
}
.task-cmd-toggle:hover {
  text-decoration: underline;
}
</style>
