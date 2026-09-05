<!-- src/components/DialogModal.vue -->
<script setup lang="ts">
const props = withDefaults(defineProps<{
  modelValue: boolean
  title?: string
  width?: 'small' | 'medium' | 'large'
  confirmText?: string
  cancelText?: string
  /** modal=居中对话框（默认）；drawer=右侧抽屉 */
  variant?: 'modal' | 'drawer'
  /** 是否渲染底部确认/取消区（默认 true；传 actions 插槽可完全自定义内容） */
  showFooter?: boolean
  /** 危险操作样式：确认按钮呈红色 */
  danger?: boolean
}>(), {
  variant: 'modal',
  showFooter: true,
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'confirm'): void
  (e: 'cancel'): void
}>()

function close() {
  emit('update:modelValue', false)
  emit('cancel')
}

function confirm() {
  emit('confirm')
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="modelValue" class="dialog-overlay" :class="[variant, width]" @click.self="close">
        <div class="dialog-content" :class="[variant, width]">
          <div class="dialog-header">
            <h3 v-if="title">{{ title }}</h3>
            <button class="close-btn" @click="close">✕</button>
          </div>
          <div class="dialog-body">
            <slot />
          </div>
          <div v-if="showFooter" class="dialog-footer">
            <slot name="actions">
              <button class="btn secondary" @click="close">{{ cancelText || '取消' }}</button>
              <button class="btn primary" :class="{ danger }" @click="confirm">{{ confirmText || '确定' }}</button>
            </slot>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* z-index 统一走 :root 变量（App.vue 集中定义），确认弹窗永远盖过抽屉与普通弹窗 */
.dialog-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--z-dialog);
}
.dialog-overlay.drawer {
  justify-content: flex-end;
  align-items: stretch;
  background: rgba(0, 0, 0, 0.35);
  z-index: var(--z-drawer);
}
.dialog-content {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 20px;
  min-width: 420px;
  max-width: 90vw;
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  color: var(--text);
}
.dialog-content.small {
  max-width: 400px;
}
.dialog-content.medium {
  max-width: 500px;
}
.dialog-content.large {
  max-width: 1600px;
  height: 85vh;
  max-height: 85vh;
}
/* 右侧抽屉形态：全高贴边滑入，宽度自适应内容 */
.dialog-content.drawer {
  min-width: 360px;
  max-width: min(480px, 92vw);
  height: 100%;
  max-height: 100%;
  border-radius: 0;
  border-top: none;
  border-bottom: none;
  border-right: none;
  animation: drawer-in 0.25s ease;
}
@keyframes drawer-in {
  from { transform: translateX(30px); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}
.dialog-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.dialog-header h3 {
  font-size: 1.2rem;
  font-weight: 600;
  margin: 0;
}
.close-btn {
  background: none;
  border: none;
  font-size: 1.5rem;
  cursor: pointer;
  color: var(--muted);
  line-height: 1;
}
.dialog-body {
  flex: 1;
  overflow-y: auto;
}
.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 20px;
}
.btn.danger {
  background: var(--danger);
  border-color: var(--danger);
}
.btn.danger:hover {
  filter: brightness(0.92);
}
.fade-enter-active, .fade-leave-active {
  transition: opacity 0.2s;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}
</style>
