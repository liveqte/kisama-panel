// src/lib/webdav.ts
/**
 * WebDAV 客户端库 —— 为配置文件云端同步（备份 / 恢复）提供底层支持
 * 能力：连接测试、目录管理、上传下载、移动复制删除、远端元信息查询，
 * 以及本地与远端配置的新旧对比（决定同步方向：本地上传覆盖远端，还是远程下载覆盖本地）
 */

// ==================== 类型定义 ====================

export interface WebDavOptions {
  /** 服务器地址，例如 https://dav.example.com/dav */
  serverUrl: string;
  username?: string;
  password?: string;
  /** 远端根目录（配置文件存放目录），例如 /kisama/configs */
  basePath?: string;
  /**
   * 中转域名（可选）：设置后所有请求改走
   * https://<中转域名>/kisamaproxy/<原始URL> 转发，
   * 用于解除浏览器对 WebDAV 服务器的 CORS 限制。
   * 与「⚙️ 设置 → 全局网络中转配置」使用同一套中转站资源。
   */
  proxyDomain?: string;
  /** 单请求超时毫秒数，默认 15000 */
  timeout?: number;
}

export interface WebDavResourceInfo {
  path: string;
  filename: string;
  isDirectory: boolean;
  /** 字节数；目录为 0 */
  size: number;
  /** 最后修改时间（epoch ms），服务器未提供时为 0 */
  lastModified: number;
  etag?: string;
  contentType?: string;
}

export class WebDavError extends Error {
  readonly statusCode: number;
  readonly method: string;
  readonly path: string;
  constructor(message: string, statusCode: number, method: string, path: string) {
    super(message);
    this.name = 'WebDavError';
    this.statusCode = statusCode;
    this.method = method;
    this.path = path;
  }
}

// ==================== 内部助手 ====================

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:displayname/><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/></d:prop>
</d:propfind>`;

function findByLocalName(root: Element | Document, name: string): Element[] {
  return Array.from(root.getElementsByTagName('*')).filter(el => el.localName === name);
}

function textOf(el: Element | undefined): string | undefined {
  return el?.textContent ?? undefined;
}

/** 解析 PROPFIND 的 multistatus 响应（兼容各服务器的命名空间前缀差异） */
function parseMultistatus(xmlText: string): WebDavResourceInfo[] {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new WebDavError('PROPFIND 响应 XML 解析失败', 500, 'PROPFIND', '');
  }
  return findByLocalName(doc, 'response').map(node => {
    const href = decodeURIComponent(textOf(findByLocalName(node, 'href')[0]) || '');
    const isDir = findByLocalName(node, 'collection').length > 0;
    const size = parseInt(textOf(findByLocalName(node, 'getcontentlength')[0]) || '0', 10) || 0;
    const modifiedRaw = textOf(findByLocalName(node, 'getlastmodified')[0]);
    const modified = modifiedRaw ? new Date(modifiedRaw).getTime() : NaN;
    const cleanPath = href.replace(/\/+$/, '') || '/';
    return {
      path: cleanPath,
      filename: cleanPath.substring(cleanPath.lastIndexOf('/') + 1),
      isDirectory: isDir,
      size,
      lastModified: Number.isNaN(modified) ? 0 : modified,
      etag: textOf(findByLocalName(node, 'getetag')[0]) || undefined,
      contentType: textOf(findByLocalName(node, 'getcontenttype')[0]) || undefined,
    };
  });
}

// ==================== 客户端主体 ====================

export class WebDavClient {
  private readonly serverRoot: string;
  private readonly basePath: string;
  private readonly proxyDomain: string;
  private readonly headers: Record<string, string>;
  private readonly timeout: number;

  constructor(options: WebDavOptions) {
    const rawUrl = options.serverUrl.trim();
    if (!/^https?:\/\//i.test(rawUrl)) {
      throw new Error(`serverUrl 必须以 http(s):// 开头: ${rawUrl}`);
    }
    this.serverRoot = rawUrl.replace(/\/+$/, '');
    this.basePath = (options.basePath || '').replace(/^\/+|\/+$/g, '');
    this.proxyDomain = (options.proxyDomain || '').trim();
    this.timeout = options.timeout ?? 15_000;
    this.headers = { Accept: '*/*' };
    if (options.username || options.password) {
      const credBytes = new TextEncoder().encode(`${options.username ?? ''}:${options.password ?? ''}`);
      let binary = '';
      credBytes.forEach(b => (binary += String.fromCharCode(b)));
      this.headers['Authorization'] = `Basic ${btoa(binary)}`;
    }
  }

  /** 拼接完整 URL：basePath + remotePath，逐段编码，容忍两端多余的斜杠 */
  private buildUrl(remotePath: string): string {
    const segs = [...this.basePath.split('/'), ...remotePath.split('/')]
      .map(s => s.trim())
      .filter(Boolean)
      .map(encodeURIComponent);
    return segs.length ? `${this.serverRoot}/${segs.join('/')}` : this.serverRoot;
  }

  /**
   * 可选中转包裹：把直连 URL 包裹为 https://<中转>/kisamaproxy/<直连URL>，
   * 借中转站服务端转发以解除浏览器 CORS 限制；未配置中转时原样返回
   */
  private wrapProxy(directUrl: string): string {
    const raw = this.proxyDomain;
    if (!raw) return directUrl;
    const base = (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).replace(/\/+$/, '');
    return `${base}/kisamaproxy/${directUrl}`;
  }

  private async request(
    method: string,
    remotePath: string,
    init: { headers?: Record<string, string>; body?: BodyInit; responseType?: 'text' | 'arraybuffer' } = {}
  ): Promise<{ status: number; headers: Record<string, string>; data: string | ArrayBuffer }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const res = await fetch(this.wrapProxy(this.buildUrl(remotePath)), {
        method,
        headers: { ...this.headers, ...init.headers },
        body: init.body,
        signal: controller.signal,
      });
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => (resHeaders[k.toLowerCase()] = v));
      const data = init.responseType === 'arraybuffer' ? await res.arrayBuffer() : await res.text();
      return { status: res.status, headers: resHeaders, data };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new WebDavError(`请求超时 (${this.timeout}ms): ${method} ${remotePath}`, 0, method, remotePath);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private assertOk(
    res: { status: number },
    method: string,
    remotePath: string,
    allowed: number[] = [200, 201, 204]
  ): void {
    if (!allowed.includes(res.status)) {
      throw new WebDavError(`${method} 失败 (HTTP ${res.status}): ${remotePath}`, res.status, method, remotePath);
    }
  }

  // -------------------- 连接与元信息 --------------------

  /**
   * 测试连通性与认证：对根目录发起 Depth:0 PROPFIND
   * 通过则静默返回；401 抛出带友好提示的 WebDavError，其余错误原样抛出
   */
  async testConnection(): Promise<void> {
    try {
      await this.stat('');
    } catch (err) {
      if (err instanceof WebDavError && err.statusCode === 401) {
        throw new WebDavError('WebDAV 认证失败：请检查用户名与密码', 401, 'PROPFIND', '/');
      }
      throw err;
    }
  }

  /**
   * 确保远程根目录（basePath）存在：
   * 先用一次 Depth:0 PROPFIND 探测，已存在则到此为止；
   * 缺失时才逐级 MKCOL 创建（已存在的层自动跳过）
   */
  async ensureBaseDir(): Promise<void> {
    if (!this.basePath) return;
    const self = await this.stat('');
    if (self) return;
    await this.mkdirp(this.basePath);
  }

  /** 查询单个资源信息；404 返回 null */
  async stat(remotePath: string): Promise<WebDavResourceInfo | null> {
    const res = await this.request('PROPFIND', remotePath, {
      headers: { Depth: '0', 'Content-Type': 'application/xml;charset=utf-8' },
      body: PROPFIND_BODY,
    });
    if (res.status === 404) return null;
    this.assertOk(res, 'PROPFIND', remotePath, [207]);
    return parseMultistatus(String(res.data))[0] ?? null;
  }

  // -------------------- 目录管理 --------------------

  /** 创建单级目录；已存在（HTTP 405）视为成功 */
  async mkdir(remotePath: string): Promise<void> {
    const res = await this.request('MKCOL', remotePath);
    this.assertOk(res, 'MKCOL', remotePath, [201, 405]);
  }

  /** 递归创建多级目录（逐级 MKCOL，已存在自动跳过） */
  async mkdirp(remotePath: string): Promise<void> {
    let cur = '';
    for (const part of remotePath.split('/').filter(Boolean)) {
      cur = `${cur}/${part}`;
      await this.mkdir(cur);
    }
  }

  // -------------------- 上传下载 --------------------

  /** 下载文本内容（UTF-8）；404 返回 null */
  async downloadText(remotePath: string): Promise<string | null> {
    const { text } = await this.downloadTextWithEtag(remotePath);
    return text;
  }

  /**
   * 下载文本并附带响应 ETag（服务器未提供时为 undefined）。
   * ETag 供 configsync 做乐观并发：PUT 带 If-Match，两台机器同时推送时
   * 后写者收到 412 并重拉重合并，杜绝互相覆盖；服务器/中转不支持时
   * 自动降级为无条件 PUT，行为与从前一致。
   */
  async downloadTextWithEtag(remotePath: string): Promise<{ text: string | null; etag?: string }> {
    const res = await this.request('GET', remotePath);
    if (res.status === 404) return { text: null };
    this.assertOk(res, 'GET', remotePath);
    return { text: String(res.data), etag: res.headers['etag'] || undefined };
  }

  /** 上传文本内容，默认自动创建父级目录 */
  async uploadText(remotePath: string, content: string, options: { ensureParents?: boolean; ifMatch?: string; ifNoneMatch?: string } = {}): Promise<void> {
    await this.uploadBinary(remotePath, new TextEncoder().encode(content), options);
  }

  /**
   * 上传二进制内容，默认自动创建父级目录。
   * @param options.ifMatch 携带 If-Match 条件头：远端 ETag 不匹配（已被他机更新）时
   *        服务器返回 412，由调用方重拉重合并
   * @param options.ifNoneMatch 传 '*' 表示仅当远端不存在时才创建（防并发新建互相覆盖）
   */
  async uploadBinary(remotePath: string, content: Uint8Array, options: { ensureParents?: boolean; ifMatch?: string; ifNoneMatch?: string } = {}): Promise<void> {
    if (options.ensureParents !== false) {
      const idx = remotePath.lastIndexOf('/');
      if (idx > 0) await this.mkdirp(remotePath.slice(0, idx));
    }
    const conditionalHeaders: Record<string, string> = {};
    if (options.ifMatch) conditionalHeaders['If-Match'] = options.ifMatch;
    if (options.ifNoneMatch) conditionalHeaders['If-None-Match'] = options.ifNoneMatch;
    const res = await this.request('PUT', remotePath, {
      headers: { 'Content-Type': 'application/octet-stream', ...conditionalHeaders },
      body: content as unknown as BodyInit,
    });
    this.assertOk(res, 'PUT', remotePath);
  }

  // -------------------- 删除与移动 --------------------

  /** 删除资源；目标不存在视为成功（幂等） */
  async delete(remotePath: string): Promise<void> {
    const res = await this.request('DELETE', remotePath);
    this.assertOk(res, 'DELETE', remotePath, [200, 204, 404]);
  }
}

// ==================== 本地配置存取（登录态） ====================

/** WebDAV 登录配置在 localStorage 中的存储键 */
export const WEBDAV_CONFIG_KEY = 'kisama_webdav_config';

/** 从 localStorage 读取已保存的 WebDAV 配置；未登录或数据损坏返回 null */
export function loadWebDavConfig(): WebDavOptions | null {
  try {
    const raw = localStorage.getItem(WEBDAV_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.serverUrl !== 'string' || !parsed.serverUrl.trim()) return null;
    return parsed as WebDavOptions;
  } catch {
    return null;
  }
}

/** 保存 WebDAV 配置到 localStorage（即"登录"） */
export function saveWebDavConfig(config: WebDavOptions): void {
  localStorage.setItem(WEBDAV_CONFIG_KEY, JSON.stringify(config));
}

/** 清除已保存的 WebDAV 配置（即"退出登录"） */
export function clearWebDavConfig(): void {
  localStorage.removeItem(WEBDAV_CONFIG_KEY);
}

/** 用已保存（或显式传入）的配置构建客户端；未登录返回 null */
export function createWebDavClient(config?: WebDavOptions | null): WebDavClient | null {
  const cfg = config ?? loadWebDavConfig();
  return cfg ? new WebDavClient(cfg) : null;
}
