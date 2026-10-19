// src/lib/endpoint.ts
// 🔎 目标地址解析：把用户随手写的一种写法，归一成「可探测/可请求」的结构。
//
// 需要全部识别的形态（面板里只给一个输入框，格式由这里兜住）：
//   77.90.52.212:26891              → 纯 TCP 探测（无协议，端口 26891）
//   http://77.90.52.212:26891       → HTTP 探测
//   https://77.90.52.212:26891      → HTTPS 探测
//   http://domain.com               → HTTP 探测，端口默认 80
//   https://domain.com              → HTTPS 探测，端口默认 443
//   domain.com:8443                 → 纯 TCP 探测
//   [2001:db8::1]:443 / 2001:db8::1 → IPv6（带端口必须加方括号）

export type EndpointScheme = 'http' | 'https' | 'tcp'
export type EndpointMode = 'http' | 'tcp'

export interface Endpoint {
  /** 原始输入（trim 后），用于展示 */
  input: string
  scheme: EndpointScheme
  host: string
  port: number
  path: string
  /** 有 scheme → 'http'（用工具发请求）；无 scheme → 'tcp'（只判端口通不通） */
  mode: EndpointMode
  /** 探测用的完整 URL（mode='http'） */
  url: string
  /** host:port，日志与 nc 用 */
  authority: string
  /** IPv6 文本（探测函数里需要单独加方括号） */
  isIPv6: boolean
}

export interface EndpointParseResult {
  endpoint?: Endpoint
  error?: string
}

export function defaultPort(scheme: EndpointScheme): number {
  if (scheme === 'https') return 443
  if (scheme === 'http') return 80
  return 80 // tcp：无协议时不做默认端口假设，仅当用户明确写了端口
}

/**
 * 解析目标地址。宽容但可预测：
 *  - 不写协议 → 只做 TCP 连接判定（不会擅自假设 http，避免用错协议误导结论）
 *  - 写了协议不写端口 → 用协议默认端口（80 / 443）
 *  - host 允许域名 / IPv4 / 方括号 IPv6；其余格式返回可读错误
 */
export function parseEndpoint(input: string): EndpointParseResult {
  const raw = String(input ?? '').trim()
  if (!raw) return { error: '请填写目标地址，例如 77.90.52.212:26891 或 https://domain.com' }
  if (/\s/.test(raw)) return { error: '地址中不能含空格' }

  // 1. 协议
  let scheme: EndpointScheme = 'tcp'
  let rest = raw
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(raw)
  if (schemeMatch) {
    const proto = schemeMatch[1].toLowerCase()
    if (proto !== 'http' && proto !== 'https') {
      return { error: `暂不支持协议 ${proto}://，仅支持 http / https，或省略协议做 TCP 探测` }
    }
    scheme = proto
    rest = raw.slice(schemeMatch[0].length)
  }

  // 2. 路径与查询（http 探测要带对路径，例如反向代理的健康检查点）
  let path = '/'
  const slashIdx = rest.indexOf('/')
  if (slashIdx >= 0) {
    path = rest.slice(slashIdx)
    rest = rest.slice(0, slashIdx)
  }
  if (path === '') path = '/'

  // 3. host / port
  let host = ''
  let port: number | null = null
  if (rest.startsWith('[')) {
    // IPv6 字面量：必须方括号包裹，端口写在括号外
    const close = rest.indexOf(']')
    if (close < 0) return { error: 'IPv6 地址缺少右方括号，正确写法如 [2001:db8::1]:443' }
    host = rest.slice(1, close)
    const tail = rest.slice(close + 1)
    if (tail) {
      if (!tail.startsWith(':')) return { error: `无法识别的地址尾部「${tail}」` }
      const parsed = parsePort(tail.slice(1))
      if (typeof parsed === 'string') return { error: parsed }
      port = parsed
    }
  } else {
    const colonCount = (rest.match(/:/g) || []).length
    if (colonCount > 1) {
      // 裸 IPv6（无端口）：不加方括号也认，但带端口必须加方括号
      host = rest
    } else if (colonCount === 1) {
      const idx = rest.indexOf(':')
      host = rest.slice(0, idx)
      const parsed = parsePort(rest.slice(idx + 1))
      if (typeof parsed === 'string') return { error: parsed }
      port = parsed
    } else {
      host = rest
    }
  }

  const isIPv6 = host.includes(':')
  if (!isValidHost(host)) {
    return { error: `主机名「${host}」无效，请使用域名（domain.com）、IPv4 或方括号 IPv6` }
  }
  if (port === null) {
    if (scheme === 'tcp') {
      return { error: '未写协议时必须带端口，例如 77.90.52.212:26891；若走 Web 请写 http:// 或 https://' }
    }
    port = defaultPort(scheme)
  }

  const hostForUrl = isIPv6 ? `[${host}]` : host
  const includePort = !(scheme === 'http' && port === 80) && !(scheme === 'https' && port === 443)
  const authority = `${hostForUrl}${isIPv6 || includePort || scheme === 'tcp' ? `:${port}` : ''}`

  return {
    endpoint: {
      input: raw,
      scheme,
      host,
      port,
      path,
      mode: scheme === 'tcp' ? 'tcp' : 'http',
      url: scheme === 'tcp' ? '' : `${scheme}://${hostForUrl}${includePort ? `:${port}` : ''}${path}`,
      authority: `${hostForUrl}:${port}`,
      isIPv6
    }
  }
}

function parsePort(text: string): number | string {
  if (!/^\d{1,5}$/.test(text)) return `端口「${text}」无效，应为 1-65535 的数字`
  const port = Number(text)
  if (port < 1 || port > 65535) return `端口 ${port} 超出范围（1-65535）`
  return port
}

function isValidHost(host: string): boolean {
  if (!host) return false
  if (host.includes(':')) {
    // 宽松的 IPv6 校验：仅允许十六进制与冒号，且至少 2 组
    return /^[0-9a-fA-F:]+$/.test(host) && host.split(':').length >= 2
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every(seg => Number(seg) <= 255)
  }
  // 域名 / 主机名：允许字母数字与连字符，各级 1-63 字符，至少两级或单标签（内网主机名）
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(host)
}
