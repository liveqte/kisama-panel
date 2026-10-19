// src/composables/useViewport.ts
import { onBeforeUnmount, ref, type Ref } from 'vue';

/**
 * 视口/设备状态（移动端适配基建）
 * 断点约定与 CSS @media 对齐：主断点 768px（≤768 视为移动端），次断点 480px。
 * 注意：本项目主题为时间驱动 auto（见 src/lib/theme.ts），禁止用 matchMedia 判断配色；
 * 本模块仅用于视口宽度与输入方式（触屏/鼠标）检测。
 */

/** 手机/平板分界断点，与 CSS 中 `@media (max-width: 768px)` 对齐 */
export const MOBILE_BREAKPOINT = 768;

function createMediaRef(query: string): Ref<boolean> {
  const mql = window.matchMedia(query);
  const matches = ref(mql.matches);
  // 单例 ref 随页面存活，监听器无需解绑
  mql.addEventListener('change', (e) => {
    matches.value = e.matches;
  });
  return matches;
}

/** ≤768px：移动端布局（全站共享单例） */
export const isMobile = createMediaRef('(max-width: 768px)');

/** 触屏设备（coarse pointer）：用于禁用 hover 类交互、启用长按手势 */
export const isTouch = createMediaRef('(pointer: coarse)');

export interface KeyboardInset {
  /** 软键盘可见（可视视口显著小于布局视口） */
  active: Ref<boolean>;
  /** 可视视口高度 px，键盘弹出时变小；不支持 visualViewport 时等于 innerHeight */
  visualHeight: Ref<number>;
}

/**
 * visualViewport 监听：软键盘弹出/收起检测（终端等输入型弹窗防遮挡用）。
 * 用后请在组件卸载时调用返回的 stop() 解绑监听。
 */
export function useKeyboardInset(): KeyboardInset & { stop: () => void } {
  const active = ref(false);
  const visualHeight = ref(window.visualViewport?.height ?? window.innerHeight);
  const vv = window.visualViewport;
  if (!vv) return { active, visualHeight, stop: () => {} };

  // 阈值过滤移动端地址栏收展带来的小幅变化
  const KEYBOARD_THRESHOLD = 120;
  const update = () => {
    visualHeight.value = vv.height;
    active.value = window.innerHeight - vv.height > KEYBOARD_THRESHOLD;
  };
  vv.addEventListener('resize', update);
  const stop = () => vv.removeEventListener('resize', update);
  update();
  onBeforeUnmount(stop);
  return { active, visualHeight, stop };
}
