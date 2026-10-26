// src/lib/node-meta.ts
// 🏷️ 节点元信息展示与版本特性开关（NodeCard / NodeTable 两种视图共用，
//    原先 8 组函数在两个组件里逐行复制，现统一收敛于此）
import { isVersionAtLeast, isGoVersion } from './version';
import type { AgentNode } from '../types';

/** 面板支持的最低 Agent 版本（0.4.8 V2 五段签名协议代际；更早版本无法连接，角标提示手动升级） */
export const MIN_SUPPORTED_AGENT_VERSION = '0.4.8';

/** 通过版本特征刚性判定当前是否为 PHP 探针节点 */
export const isPhpNode = (node: AgentNode): boolean => {
  return !!node.baseinfo?.version?.toLowerCase().includes('php');
};

/** 旧版 agent（<0.4.8）提示角标：面板已停止支持该代际协议，无法连接，仅供手动升级指引。
 *  不排除 PHP 探针节点 —— 其同样走旧 2 段签名协议，纯按版本号判定。 */
export const isLegacyAgent = (node: AgentNode): boolean => {
  const version = node.baseinfo?.version;
  return !!version && !isVersionAtLeast(version, MIN_SUPPORTED_AGENT_VERSION);
};

/** 🤖 AI 自动化按钮需要代理版本 >= 0.4.3 才支持（临时密钥模块），PHP 版本同样开放 */
export const hasAiAutomation = (node: AgentNode): boolean => {
  return isVersionAtLeast(node.baseinfo?.version, '0.4.3');
};

/** 🌐 内网映射（Argo 临时隧道）按钮 —— 仅版本 >= 0.4.5 且非 GO 版本可用（/api/argo 仅 Python 版实现） */
export const hasArgoTunnel = (node: AgentNode): boolean => {
  if (isPhpNode(node)) return false;
  if (isGoVersion(node.baseinfo?.version)) return false;
  return isVersionAtLeast(node.baseinfo?.version, '0.4.5');
};

/** 最后连接时间的相对展示 */
export const formatRelativeTime = (ts?: number): string => {
  if (!ts) return '从未连接';
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}m前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h前`;
  return `${Math.floor(hours / 24)}d前`;
};

/** 🔋 节点状态短格式（NodeCard / NodeTable 共用紧凑标记）：ON / OFF / SYNC / ERR */
export const getShortStatus = (status?: string): string => {
  if (!status) return 'OFF';
  const s = status.toLowerCase();
  if (s === 'online') return 'ON';
  if (s === 'offline') return 'OFF';
  if (s === 'syncing') return 'SYNC';
  if (s === 'error') return 'ERR';
  return 'OFF';
};

/** 操作系统图标映射 */
export const getOsIcon = (osText?: string): string => {
  if (!osText) return '💻';
  const os = osText.toLowerCase();
  if (os.includes('debian')) return '🍥';
  if (os.includes('ubuntu')) return '🟠';
  if (os.includes('centos') || os.includes('redhat') || os.includes('rhel')) return '⛑️';
  if (os.includes('fedora')) return '🧢';
  if (os.includes('alpine')) return '🗻';
  if (os.includes('arch')) return '⛺';
  if (os.includes('linux')) return '🐧';
  if (os.includes('windows')) return '🪟';
  if (os.includes('macos') || os.includes('darwin')) return '🍎';
  if (os.includes('freebsd')) return '😈';
  return '💻';
};

/** CPU 架构格式化展示 */
export const formatArch = (archText?: string): string => {
  if (!archText) return '未知';
  const arch = archText.toLowerCase();
  if (arch.includes('x86_64') || arch.includes('amd64')) return 'X86_64';
  if (arch.includes('aarch64') || arch.includes('arm64')) return 'ARM64';
  return archText.toUpperCase();
};

// ========== 🏷 主机能力标记（baseinfo.marks，agent 0.6.0 additive，NodeCard / NodeTable / NodePreview 共用） ==========
// 契约（Kisama_agent API.MD 第十五节）：marks 为 string[]，值域当前五枚、顺序固定；
// 字段缺失 = 未探测或不适用（旧版代理 / 非 Linux / 低权限副本）→ 按"未知"处理，不得猜测；
// [] = 已探测且无命中；null 非法按缺失处理；未知取值必须忽略。
// 面板只直读该字段，不做 virtualization 字符串反推。

export interface MarkMeta {
  key: 'root' | 'kvm' | 'pterodactyl' | 'systemd' | 'fuse';
  /** 胶囊展示文案 */
  label: string;
  /** 胶囊前置 emoji（允许为空：空时仅渲染 label，渲染端须跳过图标与前导空格） */
  icon: string;
  /** hover 中文说明 */
  title: string;
}

/** 已知能力标记的展示元信息（含提示文案），顺序与 API 固定顺序一致 */
export const MARK_META: MarkMeta[] = [
  { key: 'root', icon: '🔑', label: 'root', title: 'root 权限：进程有效 uid/gid = 0，可提权管理' },
  { key: 'kvm', icon: '⚡', label: 'KVM', title: 'KVM 虚拟化：/dev/kvm 存在且本进程可读写，可运行 qemu-kvm' },
  { key: 'pterodactyl', icon: '', label: '翼龙', title: '翼龙容器：运行在翼龙面板（wings）托管的容器里' },
  { key: 'systemd', icon: '⚙️', label: 'systemd', title: 'systemd：环境可驱动 systemctl 管理系统服务' },
  { key: 'fuse', icon: '💽', label: 'FUSE', title: 'FUSE：可把网络存储挂载为本地磁盘（rclone mount / sshfs 等）' },
];

/** 规范化读取节点能力标记：非数组（缺失 / null / 非法）→ []，未知值剔除，按固有顺序输出。
 *  缺失与 [] 展示层统一不渲染胶囊（区别只写进 tooltip 语义，见 formatMarksTooltip）。 */
export const getNodeMarks = (node: AgentNode): MarkMeta[] => {
  const raw = node.baseinfo?.marks;
  if (!Array.isArray(raw)) return [];
  return MARK_META.filter(m => raw.includes(m.key));
};

/** 胶囊显示文本：icon 允许为空，空时仅返回 label（不留前导空格） */
export const formatMarkText = (m: MarkMeta): string => (m.icon ? `${m.icon} ${m.label}` : m.label);

/**
 * 🎯 节点身份标签（host-kind）：紧凑场景（表格单枚胶囊）用。
 * 优先级 翼龙容器 > KVM 主机 > root 主机 —— 三者作为"这台机器是什么"的收敛身份，
 * 翼龙容器即使带 root 也以容器身份为先；KVM 主机通常以 root 运行不重复提示 root。
 * 全量能力明细由卡片 marks 行 / tooltip / 悬浮预览承担。
 */
export const getNodeTypeTag = (node: AgentNode): MarkMeta | null => {
  const marks = getNodeMarks(node);
  for (const key of ['pterodactyl', 'kvm', 'root'] as const) {
    const hit = marks.find(m => m.key === key);
    if (hit) return hit;
  }
  return null;
};

/** 全量能力标记的 hover 汇总文案：缺失（未探测）与 []（已探测无命中）语义区分明示 */
export const formatMarksTooltip = (node: AgentNode): string => {
  const raw = node.baseinfo?.marks;
  if (!Array.isArray(raw)) return '主机能力标记未探测（旧版 Agent 或非 Linux 环境不提供该字段）';
  const titles = getNodeMarks(node).map(m => m.title);
  return titles.length ? titles.join('；') : '主机能力已探测：未命中任何已知标记';
};
