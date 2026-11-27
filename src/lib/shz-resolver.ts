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
 * 抓取绕过一切 HTTP 缓存（no-store + 时间戳 query），发布页域名支持
 * 裸写（shz.al/~xxx）与带协议两种形式，路径一律保留。
 */
import { normalizeProxyHost } from './agent-client';

const SHZ_HOST_RE = /(^|\.)shz\.al$/i;

/** 识别 shz.al 动态域名节点（host 为 shz.al 或 *.shz.al；避免 xshz.al 这类误判） */
export function isShzDomain(domain: string): boolean {
  const host = normalizeProxyHost(domain);
  return !!host && SHZ_HOST_RE.test(host);
}

/** Hub 别名只接受 HTTPS、精确 shz.al 主机与 /~ 别名路径；尾斜杠属于别名身份 */
const SHZ_HUB_ALIAS_RE = /^https:\/\/shz\.al(?::443)?\/~[A-Za-z0-9+_\-$=@,;\/\[\]*]{3,}\/?$/i;

export function isShzHubAlias(domain: string): boolean {
  return SHZ_HUB_ALIAS_RE.test(String(domain || '').trim());
}

/** Hub 身份归一化：shz.al 别名原样保留，普通直连 Hub 仅剥除尾斜杠 */
export function normalizeHubIdentity(domain: string): string {
  const raw = String(domain || '').trim();
  return isShzHubAlias(raw) ? raw : raw.replace(/\/+$/, '');
}

const WITH_PROTO_RE = /https?:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
const BARE_HOST_RE = /(?:^|[^a-z0-9-])((?:[a-z0-9-]+\.)+trycloudflare\.com)/i;

/**
 * 从 shz.al 发布页解析当前 trycloudflare 隧道地址，统一返回 https://<host>。
 * 页面内容不含 trycloudflare.com 或网络失败时抛出带原因的 Error，
 * 由调用方（syncNodeBaseInfo）决定保留旧地址退回还是置离线。
 */
export async function resolveShzTarget(domain: string, timeoutMs = 8000): Promise<string> {
  const raw = String(domain || '').trim().replace(/\/+$/, '');
  const host = normalizeProxyHost(raw);
  if (!host) throw new Error('shz.al 域名为空，无法解析隧道地址');

  // 用户带协议则尊重其输入，否则默认 https（shz.al 发布页为 HTTPS 服务）。
  // 裸域名输入必须按原文保留路径：shz.al/~xxx 的 ~xxx 是发布页路径，
  // normalizeProxyHost 只剩主机名，直接拼 host 会错抓 shz.al 首页
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let text: string;
  try {
    // 🚫 双保险绕缓存：shz.al 发布页响应头为 Cache-Control: public, max-age=7200，
    //    默认缓存策略会让浏览器在隧道轮换后最长 2 小时命中本地缓存拿到旧隧道地址；
    //    no-store 禁读禁写浏览器缓存，时间戳 query（缓存键含 query）再绕过 CDN 边缘缓存，
    //    保证每轮同步抓到的都是发布页实时内容
    const bustUrl = `${url}${url.includes('?') ? '&' : '?'}_=${Date.now()}`;
    const res = await fetch(bustUrl, { signal: controller.signal, redirect: 'follow', cache: 'no-store' });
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
