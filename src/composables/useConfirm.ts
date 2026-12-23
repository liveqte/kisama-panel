// src/composables/useConfirm.ts
// ⚠️ Promise 化确认弹窗（替代原生 confirm()）：
//    模块级单例状态 + App.vue 挂载的全局 ConfirmHost（基于 DialogModal），与 useToast 同模式
import { ref } from 'vue';

export interface ConfirmOptions {
  title: string;
  /** 支持换行的正文 */
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作样式（确认按钮呈红色） */
  danger?: boolean;
  /** 盖过 AI 助手悬浮层（--z-ai-dialog）；AI 助手自身触发的确认框需开启，否则会被面板遮挡无法点击 */
  topmost?: boolean;
}

const confirmState = ref<{ visible: boolean; opts: ConfirmOptions | null }>({
  visible: false,
  opts: null,
});

let resolver: ((ok: boolean) => void) | null = null;

export function useConfirm() {
  /**
   * 弹出确认框并等待用户选择：
   *   if (!(await confirmDialog({ title: '删除隧道', message: '...', danger: true }))) return;
   */
  const confirmDialog = (opts: ConfirmOptions): Promise<boolean> => {
    // 已有弹窗未决时，先以"取消"落定旧 promise，避免悬挂
    if (resolver) resolver(false);
    return new Promise<boolean>((resolve) => {
      resolver = resolve;
      confirmState.value = { visible: true, opts };
    });
  };

  return { confirmState, confirmDialog };
}

/** 由全局 ConfirmHost 的确认/取消事件调用 */
export function resolveConfirm(ok: boolean) {
  confirmState.value.visible = false;
  resolver?.(ok);
  resolver = null;
}
