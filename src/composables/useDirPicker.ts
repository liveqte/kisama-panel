// src/composables/useDirPicker.ts
// 📂 目录/文件选择器共享内核：路径状态、列目录、进入/上级/历史回退。
// client 由调用方传入复用（避免每次进目录都 new AgentClient + getBaseInfo 重复握手）。
// FileManager（剪切/复制目标目录选择）与 UpdateModal（远程文件浏览）共用此逻辑层，
// UI 模板与样式仍由各组件自持，保持观感不变。
import { ref } from 'vue';
import type { AgentClient } from '../lib/agent-client';

/** 解析父路径：'./a/b/' → './a/'，根路径返回自身 */
export function getParentPath(path: string): string {
  let normalized = path.replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === './') {
    return './';
  }
  const purePath = normalized.startsWith('./') ? normalized.substring(2) : normalized;
  const lastSlash = purePath.lastIndexOf('/');
  if (lastSlash === -1) {
    return './';
  }
  const parentPure = purePath.substring(0, lastSlash);
  return './' + parentPure;
}

/**
 * @param getClient 返回当前会话客户端的函数（通常 () => client.value）
 * @param onError 目录加载失败时的提示回调
 */
export function useDirPicker(
  getClient: () => AgentClient | null | undefined,
  onError?: (msg: string) => void
) {
  const currentPath = ref('./');
  const entries = ref<any[]>([]);
  const selectedDest = ref('');
  const loading = ref(false);
  const history = ref<string[]>([]);

  async function load(path: string): Promise<boolean> {
    const client = getClient();
    if (!client) return false;
    loading.value = true;
    try {
      const res = await client.listFiles(path, false);
      if (res.status !== 'ok') {
        throw new Error(res.message || res.error || res.reason || '代理端未返回目录状态');
      }
      entries.value = res.files || [];
      currentPath.value = path;
      return true;
    } catch (err: any) {
      onError?.(`加载目录失败: ${err.message}`);
      return false;
    } finally {
      loading.value = false;
    }
  }

  /** 打开（重置历史并定位到初始目录），选中态同步为该目录 */
  async function open(path = './') {
    history.value = [];
    selectedDest.value = '';
    if (await load(path)) selectedDest.value = path;
  }

  /** 进入子目录（压入访问历史，供 back() 返回）；选中态同步为该目录 */
  async function enter(path: string) {
    const previous = currentPath.value;
    if (await load(path)) {
      if (path !== previous) history.value.push(previous);
      selectedDest.value = path;
    }
  }

  /** 返回上级目录（按父路径逐级向上，不依赖历史栈） */
  async function goUp() {
    const parent = getParentPath(currentPath.value);
    if (await load(parent)) selectedDest.value = parent;
  }

  /** 沿访问历史回退一步（UpdateModal 文件浏览器的「返回上级」语义）；无可回退返回 false */
  async function back(): Promise<boolean> {
    if (history.value.length === 0) return false;
    const target = history.value.pop()!;
    if (await load(target)) {
      selectedDest.value = target;
      return true;
    }
    history.value.push(target);
    return false;
  }

  return { currentPath, entries, selectedDest, loading, history, load, open, enter, goUp, back };
}
