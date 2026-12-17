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

/** ⏳ agent 0.7.0 起 /api/tempkey ttl 上限 168 小时（7 天）→ 8760 小时（365 天），默认有效期同步放宽为 365 天（五端） */
export const TEMPKEY_LONG_TTL_AGENT_VERSION = '0.7.0';

/** ⏳ 临时密钥 365 天长有效期（AI 自动化授权弹窗的预设芯片/自定义范围/默认值随节点版本切换） */
export const supportsLongTempKeyTtl = (node: AgentNode): boolean => {
  return isVersionAtLeast(node.baseinfo?.version, TEMPKEY_LONG_TTL_AGENT_VERSION);
};

/** 🌐 内网映射（Argo 临时隧道）按钮 —— 仅版本 >= 0.4.5 且非 GO 版本可用（/api/argo 仅 Python 版实现） */
export const hasArgoTunnel = (node: AgentNode): boolean => {
  if (isPhpNode(node)) return false;
  if (isGoVersion(node.baseinfo?.version)) return false;
  return isVersionAtLeast(node.baseinfo?.version, '0.4.5');
};

/** agent 0.6.2 起 /api/argo 支持 quic 字段按隧道选择边缘传输（js/py/java 三端，QUIC 建连失败自动回退 h2） */
export const ARGO_QUIC_AGENT_VERSION = '0.6.2';

/** ⚡ 内网映射创建隧道时的 QUIC 传输选项 —— 在内网映射可用基础上要求 agent >= 0.6.2 */
export const supportsArgoQuic = (node: AgentNode): boolean => {
  return hasArgoTunnel(node) && isVersionAtLeast(node.baseinfo?.version, ARGO_QUIC_AGENT_VERSION);
};

/** 🔗 agent 0.6.8 起 /api/argo/bind 双端点（POST 绑定 / DELETE 解绑 shz.al 上报）与 /api/argo 的 shz 绑定参数——py/js/java/java11 四端 */
export const ARGO_BIND_AGENT_VERSION = '0.6.8';

/** 🔗 隧道 shz.al 绑定管理入口 —— 在内网映射可用基础上要求 agent >= 0.6.8
 *  （hasArgoTunnel 已排除 php/go；0.6.8 绑定四端 py/js/java/java11 ✅、go ❌ 无 argo 模块，口径自然对齐）。 */
export const supportsArgoBind = (node: AgentNode): boolean => {
  return hasArgoTunnel(node) && isVersionAtLeast(node.baseinfo?.version, ARGO_BIND_AGENT_VERSION);
};

/** 🛰️ agent 0.6.6 起 /api/hub 三端点（GET 查询 / POST 动态注册 / DELETE 注销）——KMODE=3 hub 中继管理，py/js/java 三端 */
export const HUB_API_AGENT_VERSION = '0.6.6';

/** 🛰️ Hub 中继管理入口 —— 0.6.6+ 且 py/js/java/java11 四端（排除 php 探针与 go）。
 *  版本串 OR marks 双通道判定：正式发版的 0.6.6-* 走版本号；版本 bump 留待 publish 统一期间，
 *  已带 0.6.6 代码但版本串仍 0.6.5-* 的构建由 marks 的 kmode3 标记放行（该标记仅 0.6.6 代码输出，不会误放行旧版）。
 *  marks 的 kmode3 只是配置事实不代表中继就绪，可用性由 Hub tab 内 GET /api/hub 实查。 */
export const hasHubRelay = (node: AgentNode): boolean => {
  if (isPhpNode(node)) return false;
  if (isGoVersion(node.baseinfo?.version)) return false;
  const version = node.baseinfo?.version;
  if (isVersionAtLeast(version, HUB_API_AGENT_VERSION)) return true;
  return Array.isArray(node.baseinfo?.marks) && node.baseinfo!.marks!.includes('kmode3');
};

/** 📡 agent 0.6.7 起 /api/proxy/config 三端点（GET 快照 / POST 覆盖可变白名单 / DELETE 回落 env）——单一聚合端口白名单（hub 端口反代 + 本地反代路由共用），py/js/java/java11 四端 */
export const PROXY_WHITELIST_AGENT_VERSION = '0.6.7';

/** 📡 运行时端口白名单编辑入口 —— 0.6.7+ 且非 php / 非 go（API.MD 二十节支持矩阵，go 明确不实现）。
 *  java11 同样支持 API，与 Hub tab 一并开放。 */
export const supportsProxyWhitelist = (node: AgentNode): boolean => {
  if (isPhpNode(node)) return false;
  if (isGoVersion(node.baseinfo?.version)) return false;
  return isVersionAtLeast(node.baseinfo?.version, PROXY_WHITELIST_AGENT_VERSION);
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
// 契约（Kisama_agent API.MD 第十五节）：marks 为 string[]，值域当前十枚两类、顺序固定：
// 主机探测标记六枚（Linux 语义；0.6.8 起增 netadmin，插在主机组末尾）在前，
// 配置类标记四枚（agent 部署配置事实，全平台输出，agent 0.6.4 起三枚 / 0.6.6 起增 kmode3）追加在末尾；
// 字段缺失 = 未探测或不适用（旧版代理 / 未实现探测的低权限副本）→ 按"未知"处理，不得猜测；
// [] = 已探测且无命中（配置类标记参与后，非 Linux 平台的 marks 不再必然为空数组）；
// null 非法按缺失处理；未知取值必须忽略。面板只直读该字段，不做 virtualization 字符串反推。

export interface MarkMeta {
  key: 'root' | 'kvm' | 'pterodactyl' | 'systemd' | 'fuse' | 'netadmin' | 'kstore' | 'kmode1' | 'kmode2' | 'kmode3';
  /** 胶囊展示文案 */
  label: string;
  /** 胶囊前置 emoji（允许为空：空时仅渲染 label，渲染端须跳过图标与前导空格） */
  icon: string;
  /** hover 中文说明 */
  title: string;
}

/** 已知能力标记的展示元信息（含提示文案），顺序与 API 固定顺序一致（主机探测在前、配置类追加末尾） */
export const MARK_META: MarkMeta[] = [
  { key: 'root', icon: '🔑', label: 'root', title: 'root 权限：进程有效 uid/gid = 0，可提权管理' },
  { key: 'kvm', icon: '⚡', label: 'KVM', title: 'KVM 虚拟化：/dev/kvm 存在且本进程可读写，可运行 qemu-kvm' },
  { key: 'pterodactyl', icon: '', label: '翼龙', title: '翼龙容器：运行在翼龙面板（wings）托管的容器里' },
  { key: 'systemd', icon: '⚙️', label: 'systemd', title: 'systemd：环境可驱动 systemctl 管理系统服务' },
  { key: 'fuse', icon: '💽', label: 'FUSE', title: 'FUSE：可把网络存储挂载为本地磁盘（rclone mount / sshfs 等）' },
  { key: 'netadmin', icon: '🕸️', label: 'NET·ADMIN', title: '网络管理（agent 0.6.8 起）：进程持有 CAP_NET_ADMIN（CapEff 第 12 位），可创建/配置网络接口与改写路由/防火墙规则——组网/分流类任务的前提能力；不依据 root 推断，容器未显式授予（--cap-add NET_ADMIN）时不报' },
  // ── 配置类标记（agent 0.6.4 起，全平台输出）：agent 自身部署配置的布尔事实，非主机探测 ──
  { key: 'kstore', icon: '💾', label: '持久化', title: '任务持久化：KSTORE 已启用且密钥有效，任务数据加密落盘，重启后自动恢复' },
  { key: 'kmode1', icon: '🌀', label: 'KMODE·1', title: 'KMODE=1 启动：自动创建临时隧道，域名写入文件并监听 stdin 指令' },
  { key: 'kmode2', icon: '📡', label: 'KMODE·2', title: 'KMODE=2 启动（含 2q/2quic）：自动创建临时隧道并静默上报 shz.al；按配置值判定，不代表隧道域名已就绪' },
  { key: 'kmode3', icon: '🛰️', label: 'KMODE·3', title: 'KMODE=3 启动：注册到自建 kisama-hub 公网中继（出站 WS 长连接）；按配置值判定，不代表中继已就绪，可用性以 GET /api/hub 为准' },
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
 * 配置类标记（kstore/kmode1/kmode2）是部署配置事实而非机器身份，不参与身份胶囊；
 * 全量能力明细由悬浮预览能力行 / 胶囊 tooltip 承担。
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
  if (!Array.isArray(raw)) return '主机能力标记未探测（旧版 Agent 或未实现探测的副本不提供该字段）';
  const titles = getNodeMarks(node).map(m => m.title);
  return titles.length ? titles.join('；') : '主机能力与部署配置已探测：未命中任何已知标记';
};
