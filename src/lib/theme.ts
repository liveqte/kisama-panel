/**
 * 🌓 主题纯逻辑：供 App.vue（响应式壳）与 configsync（云同步还原）共用
 * 唯一事实源是 <html> 上的 data-theme 属性，本模块只负责"档位 → 是否深色"的换算
 */

export const THEME_KEY = 'kisama_theme';

export type ThemeMode = 'light' | 'dark' | 'auto';

/** 夜间时段边界（小时）：[18:00, 06:00) 判定为夜晚使用深色。
 *  ⚠️ index.html 的防闪烁内联脚本无法 import 本模块，常量需与其保持一致 */
export const NIGHT_START_HOUR = 18;
export const NIGHT_END_HOUR = 6;

export const isNightTime = (now: Date = new Date()): boolean => {
  const h = now.getHours();
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR;
};

/** 档位换算：auto 按当前时段判定，其余直接映射 */
export const resolveThemeDark = (mode: ThemeMode, now: Date = new Date()): boolean =>
  mode === 'auto' ? isNightTime(now) : mode === 'dark';

export const isThemeMode = (v: unknown): v is ThemeMode =>
  v === 'light' || v === 'dark' || v === 'auto';
