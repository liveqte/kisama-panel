// src/composables/useEscClose.ts
// ⎋ Esc 关闭监听（原先 FileViewer / RecycleBin / NotificationCenter 三处复制同一段 watch+addEventListener 样板）
import { watch, onBeforeUnmount, type WatchSource } from 'vue';

/**
 * @param visible 显隐状态的响应式来源（如 () => props.visible）
 * @param onClose 触发关闭的回调
 */
export function useEscClose(visible: WatchSource<boolean>, onClose: () => void) {
  const onKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') onClose();
  };

  watch(visible, (val) => {
    if (val) window.addEventListener('keydown', onKeydown);
    else window.removeEventListener('keydown', onKeydown);
  });

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown);
  });
}
