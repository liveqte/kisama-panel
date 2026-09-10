// src/lib/shz-resolver.ts
/**
 * shz.al 动态域名解析器
 *
 * shz 节点的 domain 存放的是"隧道地址发布页"（如 https://xxx.shz.al），
 * 页面内容中的 trycloudflare.com 地址才是 agent 的实际入口。
 * 本模块负责：
 *   - isShzDomain     ：识别 shz 节点（host 为 shz.al 或 *.shz.al）
 *   - resolveShzTarget：抓取发布页内容并提取当前 trycloudflare 隧道地址
 *
 * 合法性判据：页面内容含 trycloudflare.com 即认为合法。
 * 提取两步走（带协议形式 → 裸域名兜底），统一规范为 https://<host> 返回
 * （trycloudflare 仅支持 HTTPS，getTerminalWsUrl 亦依赖 https 前缀推导 wss）。
 */
import { normalizeProxyHost } from './agent-client';

const SHZ_HOST_RE = /(^|\.)shz\.al$/i;

/** 识别 shz.al 动态域名节点（host 为 shz.al 或 *.shz.al；避免 xshz.al 这类误判） */
export function isShzDomain(domain: string): boolean {
  const host = normalizeProxyHost(domain);
  return !!host && SHZ_HOST_RE.test(host);
}

const WITH_PROTO_RE = /https?:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
const BARE_HOST_RE = /(?:^|[^a-z0-9-])((?:[a-z0-9-]+\.)+trycloudflare\.com)/i;

/**
 * 从 shz.al 发布页解析当前 trycloudflare 隧道地址，统一返回 https://<host>。
 * 页面内容不含 trycloudflare.com 或网络失败时抛出带原因的 Error，
 * 由调用方（syncNodeBaseInfo）决定保留旧地址退回还是置离线。
 */
export async function resolveShzTarget(domain: string, timeoutMs = 8000): Promise<string> {
  const host = normalizeProxyHost(domain);
  if (!host) throw new Error('shz.al 域名为空，无法解析隧道地址');

  // 用户带协议则尊重其输入，否则默认 https（shz.al 发布页为 HTTPS 服务）
  const url = /^https?:\/\//i.test(domain) ? domain.replace(/\/+$/, '') : `https://${host}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let text: string;
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } catch (e: any) {
    const reason = e?.name === 'AbortError' ? '请求超时' : (e?.message || '网络错误');
    throw new Error(`shz.al 页面获取失败 (${reason})，请检查页面是否可访问且允许跨域读取`);
  } finally {
    clearTimeout(timer);
  }

  const targetHost = text.match(WITH_PROTO_RE)?.[1] || text.match(BARE_HOST_RE)?.[1];
  if (!targetHost) {
    throw new Error('shz.al 页面内容中未发现 trycloudflare.com 隧道地址');
  }
  return `https://${targetHost.toLowerCase()}`;
}
