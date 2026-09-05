// src/composables/useToast.ts
import { ref } from 'vue';
import { useNotificationCenter } from './useNotificationCenter';

export type ToastType = 'success' | 'error' | 'info';

interface ToastState {
  show: boolean;
  message: string;
  type: ToastType;
}

// 核心单例状态：确保所有组件调用的都是同一个全局唯一的通知视图
const toastState = ref<ToastState>({
  show: false,
  message: '',
  type: 'info'
});

let toastTimer: ReturnType<typeof setTimeout> | null = null;

const { addNotification } = useNotificationCenter();

export function useToast() {
  /**
   * 全局统一提示：showToast(message, type?, duration?)
   * 同时记入通知中心历史，避免一闪而过没看清
   */
  const showToast = (message: string, type: ToastType = 'info', duration = 3000) => {
    if (toastTimer) clearTimeout(toastTimer);

    if (message) addNotification({ kind: 'toast', type, message });

    // 写入全局单例状态
    toastState.value = { show: true, message, type };

    // 自动无感关闭
    toastTimer = setTimeout(() => {
      toastState.value.show = false;
    }, duration);
  };

  return {
    toastState,
    showToast
  };

}

