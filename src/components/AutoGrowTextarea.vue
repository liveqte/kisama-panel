<script setup lang="ts">
// 📝 自适应多行输入框：高度跟随内容行数，空/短内容保持紧凑基线，超长则内部滚动。
//
// 用在「编辑脚本」处：脚本动辄上百行，固定 rows 会导致要么看不全、要么把整页顶走。
// 通过 v-model 双向绑定，父组件仍按普通 textarea 使用。
import { nextTick, onMounted, ref, watch } from 'vue'
import { growToContent } from '../lib/auto-grow'

const props = withDefaults(defineProps<{
  modelValue: string
  rows?: number
  placeholder?: string
  /** 最大高度（px），超出后内部滚动 */
  maxHeight?: number
  /** 透传 class（父组件用来做布局/主题） */
  textareaClass?: string
}>(), {
  rows: 6,
  maxHeight: 320
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

const el = ref<HTMLTextAreaElement | null>(null)

function schedule() {
  nextTick(() => growToContent(el.value, { maxHeight: props.maxHeight }))
}

function onInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLTextAreaElement).value)
  schedule()
}

// 外部值变化（例如点「编辑」带入原脚本、或点「取消」清空）也要重新量一次
watch(() => props.modelValue, schedule)
watch(() => props.maxHeight, schedule)
onMounted(schedule)

/** 供父组件在挂载时机不确定时手动触发（例如在同一次 tick 里刚切换 v-if） */
defineExpose({ refresh: schedule })
</script>

<template>
  <textarea
    ref="el"
    :value="modelValue"
    :rows="rows"
    :placeholder="placeholder"
    :class="textareaClass"
    @input="onInput"
  ></textarea>
</template>
