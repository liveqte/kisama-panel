// src/composables/useDirPicker.ts
// 📂 目录/文件选择器共享内核：路径状态、列目录、进入/上级/历史回退。
// client 由调用方传入复用（避免每次进目录都 new AgentClient + getBaseInfo 重复握手）。
// FileManager（剪切/复制目标目录选择）与 UpdateModal（远程文件浏览）共用此逻辑层，
// UI 模板与样式仍由各组件自持，保持观感不变。
import { ref } from 'vue';
import type { AgentClient } from '../lib/agent-client';

/**
 * 面板路径口径（与 agent 文件 API 对齐，支持根外路径与绝对路径）：
 * - 相对路径以 FILE_ROOT 为基准：根内保持 './a/b'；根外保留前导 '../'（可连续多级）
 * - 绝对路径保留系统语义（Unix '/'、Windows 盘符 'C:/'），'..' 不会越过绝对根
 * - 空输入 / '.' / './' 归一化为 './'；字符串分隔符统一为 '/'，输入中的 '\' 一并兼容
 */
export function normalizePanelPath(raw: string): string {
  const trimmed = (raw ?? '').trim().replace(/\\/g, '/');
  if (!trimmed) return './';
  const drive = trimmed.match(/^([A-Za-z]:)(?:\/|$)/);
  const absolute = !drive && trimmed.startsWith('/');
  const body = drive ? trimmed.slice(drive[1].length) : trimmed;
  const segs: string[] = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (drive || absolute) {
        if (segs.length) segs.pop();
      } else if (segs.length && segs[segs.length - 1] !== '..') {
        segs.pop();
      } else {
        segs.push('..');
      }
    } else {
      segs.push(seg);
    }
  }
  if (drive) return `${drive[1]}/${segs.join('/')}`;
  if (absolute) return `/${segs.join('/')}`;
  if (!segs.length) return './';
  if (segs[0] === '..') return segs.join('/');
  return `./${segs.join('/')}`;
}

/** 是否为绝对根路径（'/' 或 'C:/'）：没有可继续向上的上级 */
export function isAbsoluteRootPath(path: string): boolean {
  const p = normalizePanelPath(path);
  return p === '/' || /^[A-Za-z]:\/$/.test(p);
}

/** 取路径最后一段名称（兼容 '../'、绝对路径与 Windows 分隔符） */
export function getBaseName(path: string): string {
  const p = normalizePanelPath(path);
  if (p === './' || p === '/' || /^[A-Za-z]:\/$/.test(p)) return '';
  return p.split('/').pop() || '';
}

/** 解析父路径：根内 './a/b' → './a'，'a' → './'；根外 '../a' → '..'，'..' → '../..'；绝对路径走到 '/' / 'C:/' 为止 */
export function getParentPath(path: string): string {
  const p = normalizePanelPath(path);
  // FILE_ROOT 根自身：放宽根外访问后上级为 '..'（旧版把沙箱根当终点）
  if (p === './') return '..';
  if (p === '/' || /^[A-Za-z]:\/$/.test(p)) return p;
  if (/^[A-Za-z]:\//.test(p)) {
    const idx = p.lastIndexOf('/');
    return idx <= 2 ? p.slice(0, 3) : p.slice(0, idx);
  }
  if (p.startsWith('/')) {
    const idx = p.lastIndexOf('/');
    return idx <= 0 ? '/' : p.slice(0, idx);
  }
  if (p === '..' || p.startsWith('../')) {
    const segs = p.split('/');
    if (segs.every(s => s === '..')) return `${p}/..`;
    return p.slice(0, p.lastIndexOf('/'));
  }
  const body = p.slice(2);
  const idx = body.lastIndexOf('/');
  return idx === -1 ? './' : './' + body.slice(0, idx);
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
