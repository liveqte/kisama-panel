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
