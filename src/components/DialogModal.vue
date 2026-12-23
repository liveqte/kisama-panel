<!-- src/components/DialogModal.vue -->
<script setup lang="ts">
const props = withDefaults(defineProps<{
  modelValue: boolean
  title?: string
  /** 标题悬停提示（长说明收进 tooltip，保持弹窗简洁） */
  titleTip?: string
  width?: 'small' | 'medium' | 'wide' | 'large'
  confirmText?: string
  cancelText?: string
  /** modal=居中对话框（默认）；drawer=右侧抽屉 */
  variant?: 'modal' | 'drawer'
  /** 是否渲染底部确认/取消区（默认 true；传 actions 插槽可完全自定义内容） */
  showFooter?: boolean
  /** 危险操作样式：确认按钮呈红色 */
  danger?: boolean
  /** 全屏模式：内容铺满整个视口（配合 header-actions 插槽放切换按钮） */
  fullscreen?: boolean
  /** 内容自适应高度：不再固定 85vh，内容少时随内容收放（超限时仍走内部滚动） */
  autoHeight?: boolean
  /** 最高层级：盖过 AI 助手悬浮层（用于 AI 助手自身的设置弹窗，避免被面板遮挡） */
  topmost?: boolean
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
      <div v-if="modelValue" class="dialog-overlay" :class="[variant, width, { topmost }]" @click.self="close">
        <div class="dialog-content" :class="[variant, width, { fullscreen, 'auto-height': autoHeight }]">
          <div class="dialog-header">
            <h3 v-if="title" :title="titleTip || undefined">{{ title }}</h3>
            <div class="header-actions">
              <slot name="header-actions" />
              <button class="close-btn" data-ai-id="ai-dialog-close" @click="close" title="关闭">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M3 3L13 13M13 3L3 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                </svg>
              </button>
            </div>
          </div>
          <div class="dialog-body">
            <slot />
          </div>
          <div v-if="showFooter" class="dialog-footer">
            <slot name="actions">
              <button class="btn secondary" data-ai-id="ai-dialog-cancel" @click="close">{{ cancelText || '取消' }}</button>
              <button class="btn primary" data-ai-id="ai-dialog-confirm" :class="{ danger }" @click="confirm">{{ confirmText || '确定' }}</button>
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
/* 最高层级弹窗：高于 AI 助手悬浮层（--z-ai），AI 助手设置等自身配置弹窗使用 */
.dialog-overlay.topmost {
  z-index: var(--z-ai-dialog);
}
.dialog-content {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 20px;
  /* 手机上以 90vw 封顶：min-width 用 min() 保证永远不大于 max-width（否则 min 赢、弹窗溢出视口） */
  min-width: min(420px, 90vw);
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
/* 宽屏弹窗（AI 助手设置等表单内容较多的弹窗）：桌面端加宽，移动端仍按 90vw 显示 */
.dialog-content.wide {
  width: min(860px, 90vw);
  max-width: min(860px, 90vw);
}
.dialog-content.large {
  max-width: 1600px;
  height: 85vh;
  height: 85dvh;
  max-height: 85vh;
  max-height: 85dvh;
}
/* 内容自适应高度（autoHeight）：短内容弹窗不固定 85vh，随内容收放；需后置覆盖 large 档默认高度 */
.dialog-content.auto-height {
  height: auto;
  max-height: 85vh;
  max-height: 85dvh;
}
/* 全屏形态：铺满视口（需后置覆盖 large 档的宽高限制；dvh 兼容软键盘/浏览器工具栏） */
.dialog-content.fullscreen {
  width: 100vw;
  max-width: 100vw;
  height: 100vh;
  height: 100dvh;
  max-height: 100vh;
  max-height: 100dvh;
  border-radius: 0;
}
/* 右侧抽屉形态：全高贴边滑入，宽度自适应内容 */
.dialog-content.drawer {
  min-width: min(360px, 92vw);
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
.header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.dialog-header h3 {
  font-size: 1.2rem;
  font-weight: 600;
  margin: 0;
}
.dialog-header h3[title] {
  cursor: help;
}
.close-btn {
  background: none;
  border: none;
  cursor: pointer;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  transition: background-color 0.2s ease, color 0.2s ease;
}
.close-btn:hover {
  background: var(--surface-3);
  color: var(--text);
}
/* 移动端触控目标放大到 40px（桌面保持紧凑 24px） */
@media (max-width: 768px) {
  .close-btn {
    width: 40px;
    height: 40px;
  }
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
