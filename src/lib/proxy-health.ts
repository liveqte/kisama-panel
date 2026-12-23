// src/lib/proxy-health.ts
// 中传代理站点池健康嗅探（共享模块）
// 判据与 task-daemon/Setting 一致：{domain}/kisamaproxy/https://api.cdnjs.com/libraries?limit=1 返回 2xx 即视为可用
// 特性：single-flight + 冷却期 —— 多个调用方（单节点刷新 / 全部同步 / 后台守护）并发触发时只真正执行一轮探测

const PROXY_CONFIG_KEY = 'kisama_proxy_config';
const PROBE_PATH = '/kisamaproxy/https://api.cdnjs.com/libraries?limit=1';
const PROBE_TIMEOUT_MS = 3000;
const COOLDOWN_MS = 10_000;

export interface ProxyPoolConfig {
  enabled: boolean;
  allSites?: boolean;
  domains: string[];
  healthyDomains?: string[];
}

let inflight: Promise<ProxyPoolConfig | null> | null = null;
let lastProbedAt = 0;

export function readProxyConfig(): ProxyPoolConfig | null {
  try {
    const raw = localStorage.getItem(PROXY_CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * 单域名探活原语（全项目唯一判据）：GET {domain}/kisamaproxy/https://api.cdnjs.com/libraries?limit=1
 * 返回 2xx 即视为可用
 */
export async function probeDomain(domain: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${domain}${PROBE_PATH}`, { method: 'GET', signal: controller.signal });
    return res.ok && res.status >= 200 && res.status < 300;
  } catch {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface ProbeDomainsOptions {
  timeoutMs?: number;
  /** 每个域名探测完成后回调（供设置页实时更新可用状态圆点） */
  onResult?: (domain: string, alive: boolean) => void;
}

/**
 * UI 探测入口：探测指定域名列表（可包含设置表单中尚未保存的域名），结果经 onResult 回传。
 * 不回写 healthyDomains 绿灯池、不受冷却/single-flight 约束 —— 与 probeProxyPoolHealth
 * 的后台自动探测各司其职，互不干扰。
 */
export async function probeDomains(
  domains: string[],
  opts?: ProbeDomainsOptions
): Promise<Record<string, boolean>> {
  const results: Record<string, boolean> = {};
  await Promise.all(domains.map(async (domain) => {
    const alive = await probeDomain(domain, opts?.timeoutMs);
    results[domain] = alive;
    opts?.onResult?.(domain, alive);
  }));
  return results;
}

function writeProxyConfig(config: ProxyPoolConfig) {
  try {
    localStorage.setItem(PROXY_CONFIG_KEY, JSON.stringify(config));
  } catch (e) {
    console.error('[Proxy Health] 中转池回写失败:', e);
  }
}

/** 全局中转连接域名功能是否开启（开启且池中有站才允许探测） */
export function isProxyTunnelEnabled(): boolean {
  const parsed = readProxyConfig();
  return !!parsed?.enabled && Array.isArray(parsed.domains) && parsed.domains.length > 0;
}

async function doProbe(): Promise<ProxyPoolConfig | null> {
  const parsed = readProxyConfig();
  if (!parsed || !parsed.enabled || !Array.isArray(parsed.domains) || parsed.domains.length === 0) {
    lastProbedAt = Date.now();
    return parsed;
  }

  // 并发探测所有中传域名的存活状态（共享探活原语，超时封顶防止拖慢调用方）
  const results = await Promise.all(
    parsed.domains.map(async (domain: string) => ({
      domain,
      alive: await probeDomain(domain)
    }))
  );

  const activeHealthyDomains = results.filter(r => r.alive).map(r => r.domain);
  const updated: ProxyPoolConfig = {
    ...parsed,
    // 全灭时平滑降级回全量池，与 Setting/task-daemon 原有策略保持一致
    healthyDomains: activeHealthyDomains.length > 0 ? activeHealthyDomains : parsed.domains
  };
  writeProxyConfig(updated);
  lastProbedAt = Date.now();
  console.log(`📡 [Proxy Health] 中传站点动态嗅探完成。可用: ${activeHealthyDomains.length}/${parsed.domains.length}`);
  return updated;
}

/**
 * 探测中转池健康状态（幂等）：
 * - 功能未开启（enabled=false 或池子为空）时零开销直接返回，绝不发起任何探测请求
 * - 冷却期内直接复用上次结果，不发起新请求
 * - 多个并发调用共享同一轮探测（single-flight）
 */
export function probeProxyPoolHealth(): Promise<ProxyPoolConfig | null> {
  const parsed = readProxyConfig();
  // 🚫 硬门禁：全局中转连接域名功能没开 → 不管自动探测还是手动探测一律不探测
  if (!isProxyTunnelEnabled()) return Promise.resolve(parsed);
  if (Date.now() - lastProbedAt < COOLDOWN_MS) return Promise.resolve(parsed);
  if (inflight) return inflight;
  inflight = doProbe().finally(() => {
    inflight = null;
  });
  return inflight;
}

// ==================== HTTPS 安全上下文出站路由（方案 B / 节点远程能力共享） ====================
// 硬约束：页面为 https 时，严禁直连任何 http:// 目标（混合内容 MIXED CONTENT）。
// 此类请求必须经 https:// 中转，没有可用中转时直接拒绝（denied），绝不回退直连。
// 判定只读 window.location——不依赖主题/视口媒体查询。

import type { NodeRelayMode } from '../types';

const HTTPS_RELAY_DENIED_MESSAGE =
  '当前页面为 HTTPS 安全上下文，禁止直连明文 HTTP 节点。请到 设置 → 通用设置 开启「全局中转连接域名功能」' +
  '并至少配置一个 HTTPS 中转站点，或为该节点配置 HTTPS 地址（含 KMODE=3 HTTPS Hub）；已取消本次请求，未发送任何凭据。';

/** 浏览器是否处于 HTTPS 页面（安全上下文） */
export function isSecureHttpsContext(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.location.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 该目标是否必须经 HTTPS 中转（HTTPS 页面 + http 目标） */
export function requiresHttpsRelay(targetUrl: string): boolean {
  if (!isSecureHttpsContext()) return false;
  try {
    return new URL(targetUrl, window.location.href).protocol === 'http:';
  } catch {
    return false;
  }
}

function outboundHostKey(domain: string): string {
  return String(domain || '')
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .toLowerCase();
}

function asHttpsBase(domain: string): string | null {
  const d = String(domain || '').trim().replace(/\/+$/, '');
  return /^https:\/\//i.test(d) ? d : null;
}

export type OutboundRoute =
  | { mode: 'direct'; reason: string }
  | { mode: 'relay'; base: string; reason: string; securityOverride?: boolean }
  | { mode: 'denied'; code: 'https_mixed_content' | 'no_https_relay'; message: string };

/**
 * 统一的安全出站路由决策：
 * 1) HTTPS 页面 + http 目标：强制走 HTTPS 中转（覆盖 relayMode='direct' / PHP 反代节点直连约定）；
 *    中转池未启用、池为空或无 https 域名时返回 denied（调用方不得发起明文 fetch）。
 * 2) 其它场景：完全沿用旧选路语义（PHP 反代直连 > forceProxy > relayMode > 全局池）。
 */
export function resolveOutboundRoute(
  targetUrl: string,
  opts?: { relayMode?: NodeRelayMode; forceProxy?: string; isPhpProxyNode?: boolean }
): OutboundRoute {
  const target = String(targetUrl || '').trim();
  if (!target) return { mode: 'direct', reason: 'empty-target' };
  const targetHost = outboundHostKey(target);

  if (requiresHttpsRelay(target)) {
    const cfg = readProxyConfig();
    const healthyHttps = (Array.isArray(cfg?.healthyDomains) ? cfg.healthyDomains : [])
      .map(asHttpsBase)
      .filter((d): d is string => !!d);
    const allHttps = (Array.isArray(cfg?.domains) ? cfg.domains : [])
      .map(asHttpsBase)
      .filter((d): d is string => !!d);
    const pool = healthyHttps.length ? healthyHttps : allHttps;
    const usable = pool.filter(d => outboundHostKey(d) !== targetHost);
    // 功能未开启（关闭视为“无可用中转→拒绝”，不是“允许直连”）/ 无 https 域名 → 拒绝
    if (!cfg?.enabled || !Array.isArray(cfg.domains) || cfg.domains.length === 0 || usable.length === 0) {
      return { mode: 'denied', code: 'no_https_relay', message: HTTPS_RELAY_DENIED_MESSAGE };
    }
    // forceProxy 仅在合法 https 且非自中转时优先（仍要求池功能已启用且有可用 https 中转）
    const explicit = asHttpsBase(opts?.forceProxy || '');
    if (explicit && outboundHostKey(explicit) !== targetHost) {
      return { mode: 'relay', base: explicit, reason: 'https-security:forceProxy', securityOverride: true };
    }
    return {
      mode: 'relay',
      base: usable[Math.floor(Math.random() * usable.length)],
      reason: 'https-security',
      securityOverride: true,
    };
  }

  // ---- 非安全强制场景：沿用既有语义 ----
  if (opts?.isPhpProxyNode) return { mode: 'direct', reason: 'php-proxy-node' };
  const explicit = String(opts?.forceProxy || '').trim().replace(/\/+$/, '');
  if (explicit) {
    if (outboundHostKey(explicit) === targetHost) return { mode: 'direct', reason: 'force-proxy-self' };
    return { mode: 'relay', base: explicit, reason: 'forceProxy' };
  }
  const relayMode = opts?.relayMode ?? 'auto';
  if (relayMode === 'direct') return { mode: 'direct', reason: 'relayMode-direct' };

  const cfg = readProxyConfig();
  if (!cfg) return { mode: 'direct', reason: 'no-proxy-config' };
  const pool = Array.isArray(cfg.healthyDomains) ? cfg.healthyDomains : (Array.isArray(cfg.domains) ? cfg.domains : []);
  const force = relayMode === 'force';
  if (!cfg.enabled && !force) return { mode: 'direct', reason: 'proxy-disabled' };
  if (pool.length === 0) return { mode: 'direct', reason: 'empty-pool' };
  const isTargetHttps = /^https:\/\//i.test(target);
  const shouldTunnel = force || !!cfg.allSites || !isTargetHttps;
  if (!shouldTunnel) return { mode: 'direct', reason: 'https-target-kept-direct' };
  const usable = pool
    .map((d: string) => String(d || '').trim().replace(/\/+$/, ''))
    .filter((d: string) => !!d && outboundHostKey(d) !== targetHost);
  if (usable.length === 0) return { mode: 'direct', reason: 'only-self-relay' };
  return {
    mode: 'relay',
    base: usable[Math.floor(Math.random() * usable.length)],
    reason: force ? 'relayMode-force' : 'global-proxy',
  };
}
