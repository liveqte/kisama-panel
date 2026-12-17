// src/types/index.ts
// import { AgentClient } from '../lib/agent-client';
import type { BaseInfo } from '../lib/agent-client'; 

// 业务扩展类型

/**
 * 节点级中转模式（三态）：
 * - auto（缺省）：跟随 Setting 的全局中转开关与「中转全部站点」门禁；
 * - force：强制走中转站点池（独立于全局开关，适用于证书无效的 HTTPS 节点；
 *   仍受"节点自身域名不能中转自己"与 PHP 反代节点直连约束）；
 * - direct：强制直连（即使全局中转已开启）。
 */
export type NodeRelayMode = 'auto' | 'force' | 'direct';

export interface AgentNode {
  id: string;
  name: string;
  domain: string;
  /**
   * 动态域名解析结果（shz.al 节点）：从 shz.al 页面解析出的 trycloudflare 隧道地址。
   * 连接时优先于 domain 使用；domain 语义不变（保存 shz.al 源域名，仅作展示）。
   * 易变缓存字段，刻意不纳入 nodeStableSignature。
   */
  resolvedUrl?: string;
  eciesPrivateKey?: string;
  ecdsaPrivateKey?: string; 
  baseinfo?: BaseInfo | null;
  createdAt: number;
  updatedAt?: number;
  lastConnected?: number;
  status?: 'online' | 'offline' | 'syncing' | 'error';
  ipType?: 'isp' | 'hosting' | 'business' | string;
  flag?: string; // 国旗码（两位大写，如 US / DE），持久化后刷新可免请求
  onetimeTasks?: string[];
  cronTasks?: Record<string, string>;
  // 🚪 「停用仓库」（面板本地语义，节点永不感知）：onetimeTasks/cronTasks 两张表只装启用任务，
  //    停用 = 条目移入仓库并按现有链路推送剔除后的整表（节点侧任务从此不存在）；
  //    守护进程丢失回灌与离线待同步推的同样是启用表 → 仓库内容不会被误恢复到节点。
  //    与启用表同构、随节点对象走云同步/备份；undefined = 仓库为空（旧数据零迁移）。
  disabledOnetimeTasks?: string[];
  disabledCronTasks?: Record<string, string>;
  // 🔁 本地任务改动待同步标记：主机离线时的任务增删改先落本地并置位；
  //    旧版 Java/Java11 <0.7.2 的启动任务生命周期闩锁拒写同样置位（节点在线，
  //    升级代理到 0.7.2+ 后自动推送）。TaskManager/守护进程握手成功后自动推送并清除。
  //    设备本地状态：不纳入 nodeStableSignature 比对，云同步打包时剥离
  tasksPendingSync?: boolean;
  Encryption?: boolean;
  forceNoiseWss?: boolean;
  incognitoMode?: boolean; // 无痕模式：开启时不将终端历史命令写入磁盘
  relayMode?: NodeRelayMode; // 节点级中转模式，缺省 auto 跟随全局
}

export interface NodeFormData {
  id?: string;
  name: string;
  domain: string;
  eciesPrivateKey?: string;
  ecdsaPrivateKey?: string;
  forceNoiseWss?: boolean;
  incognitoMode?: boolean; // 无痕模式：开启时不将终端历史命令写入磁盘
  relayMode?: NodeRelayMode;
}

export interface NodeConfigExport {
  version: string;
  exportedAt: number;
  nodes: AgentNode[];
}

/**
 * 基础日志字段
 */
interface BaseTaskLog {
  ts: string;         // 对应文档中的 ts
  cmd: string;        // 对应文档中的 cmd
  output: string;
  exitcode: number;   // 0 通常表示成功，非 0 表示失败
  formatted: string;  // 格式化后的输出
}

/**
 * 启动任务 (Onetime)
 */
export interface OnetimeTaskLog extends BaseTaskLog {
  type: 'onetime';
}

/**
 * 定时任务 (Cron)
 */
export interface CronTaskLog extends BaseTaskLog {
  type: 'cron';
  cron: string;       // 定时任务特有的表达式字段
}