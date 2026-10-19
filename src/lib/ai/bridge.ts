// src/lib/ai/bridge.ts
// AI 执行器与 App.vue 开窗注册表之间的窄桥：
// executor 不直接 import App（避免循环依赖），App 在 setup 时注册开窗能力。

export type AiNodePanelName = 'terminal' | 'terminal2' | 'fileManager' | 'taskManager' | 'aiPrompt' | 'argoTunnel';
export type AiSettingsTab = 'keys' | 'general' | 'styles' | 'scripts';

export interface AiBridge {
  /** 打开「添加/编辑节点」表单弹窗 */
  openNodeForm(): void;
  /** 打开设置弹窗（tab 切换由执行器点击对应锚点完成） */
  openSettings(tab?: AiSettingsTab): void;
  /** 打开某节点的功能面板（终端/文件管理器等），返回是否找到节点 */
  openNodePanel(panel: AiNodePanelName, nodeNameOrId: string): boolean;
  /** 打开探针下载弹窗 */
  openAgentDownload(): void;
  /** 切换主题（auto=自动档：白天浅色 / 18:00–06:00 深色） */
  setTheme(mode: 'light' | 'dark' | 'auto'): void;
}

let bridge: AiBridge | null = null;

export function registerAiBridge(b: AiBridge) {
  bridge = b;
}

export function getAiBridge(): AiBridge | null {
  return bridge;
}
