<script setup lang="ts">
// 🧩 模板字段表单：按 BlockDecl.fields 声明式渲染成紧凑栅格。
// 抽出组件的理由：条件块与动作块的表单结构完全一致，避免在主组件里重复两遍。
//  - 宽度提示走 FieldSpec.width：half 一行 2~3 个、quarter 更窄、full 独占整行
//  - 说明（hint）做成标题旁的 ⓘ 悬浮提示，不占版面（表单因此矮一大截）
//  - 值统一存于父组件的 tplValues，键为 `${blockId}.${key}`
import type { BlockDecl, FieldSpec } from '../lib/task-templates/types'
import { fieldKey, fieldPlaceholder, isChecked, isFieldRequired, type FieldValue } from '../lib/task-templates/registry'

const props = defineProps<{
  block: BlockDecl
  values: Record<string, FieldValue>
}>()

const emit = defineEmits<{
  (e: 'set-checkbox', blockId: string, key: string, checked: boolean): void
}>()

function setCheckbox(spec: FieldSpec, checked: boolean) {
  emit('set-checkbox', props.block.id, spec.key, checked)
}

/** 栅格列跨度：full 独占整行，quarter 更窄，其余半宽 */
function spanClass(spec: FieldSpec): string {
  if (spec.width === 'full' || spec.type === 'textarea') return 'span-full'
  if (spec.width === 'quarter' || spec.type === 'number') return 'span-quarter'
  return 'span-half'
}
</script>

<template>
  <div class="tpl-fields" data-ai-id="ai-tplf-form">
    <div
      v-for="spec in block.fields"
      :key="spec.key"
      class="tpl-field"
      :class="spanClass(spec)"
    >
      <label class="tpl-field-label" :title="spec.hint || undefined">
        {{ spec.label }}<span v-if="isFieldRequired(spec)" class="tpl-required">*</span>
        <span v-if="spec.hint" class="tpl-hint-dot" aria-hidden="true">ⓘ</span>
      </label>
      <label v-if="spec.type === 'checkbox'" class="tpl-checkbox" :title="spec.hint || undefined">
        <input
          type="checkbox"
          data-ai-id="ai-tplf-checkbox"
          :checked="isChecked(values[fieldKey(block.id, spec.key)])"
          @change="setCheckbox(spec, ($event.target as HTMLInputElement).checked)"
        />
        <span>{{ spec.placeholder || '启用' }}</span>
      </label>
      <select
        v-else-if="spec.type === 'select'"
        v-model="values[fieldKey(block.id, spec.key)]"
        class="tpl-input"
        data-ai-id="ai-tplf-select"
      >
        <option v-for="opt in spec.options || []" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
      </select>
      <input
        v-else-if="spec.type === 'number'"
        v-model="values[fieldKey(block.id, spec.key)]"
        type="number"
        class="tpl-input"
        data-ai-id="ai-tplf-number"
        :min="spec.min"
        :max="spec.max"
        :placeholder="fieldPlaceholder(spec)"
      />
      <textarea
        v-else-if="spec.type === 'textarea'"
        v-model="values[fieldKey(block.id, spec.key)]"
        rows="3"
        class="tpl-input tpl-textarea"
        data-ai-id="ai-tplf-textarea"
        :placeholder="fieldPlaceholder(spec)"
      ></textarea>
      <input
        v-else
        v-model="values[fieldKey(block.id, spec.key)]"
        :type="spec.type === 'secret' ? 'password' : 'text'"
        class="tpl-input"
        data-ai-id="ai-tplf-input"
        :placeholder="fieldPlaceholder(spec)"
        :title="spec.hint || undefined"
        autocomplete="off"
      />
    </div>
  </div>
</template>

<style scoped>
/* 自动栅格：容器宽度够就一排放多个字段，窄屏自动回落单列 */
.tpl-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px 10px;
  padding: 2px 10px 10px;
}
.tpl-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.span-half {
  grid-column: span 2;
}
.span-quarter {
  grid-column: span 1;
}
.span-full {
  grid-column: 1 / -1;
}
.tpl-field-label {
  font-size: 0.76rem;
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tpl-hint-dot {
  font-size: 0.72rem;
  opacity: 0.55;
  flex-shrink: 0;
}
.tpl-required {
  color: var(--danger);
}
.tpl-input {
  width: 100%;
  padding: 4px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.8rem;
  font-family: monospace;
  outline: none;
  box-sizing: border-box;
}
.tpl-input:focus {
  border-color: var(--primary);
}
.tpl-textarea {
  resize: vertical;
  line-height: 1.45;
  min-height: 56px;
}
.tpl-checkbox {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.78rem;
  cursor: pointer;
  padding-top: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tpl-checkbox input[type='checkbox'] {
  cursor: pointer;
  flex-shrink: 0;
}

@media (max-width: 768px) {
  /* 移动端：一律单列，避免字段被压得过窄 */
  .span-half,
  .span-quarter {
    grid-column: 1 / -1;
  }
}
</style>
