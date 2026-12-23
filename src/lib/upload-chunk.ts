// src/lib/upload-chunk.ts
// 上传链路共享内核：分块大小决策、裸流重试、路径切分与
// 裸流分块上传引擎（FileManager.vue 文件管理器与 update.ts agent 自更新
// 两条上传链路共用，勿在调用方各自硬编码）
import type { AgentClient, FileUploadRawResponse } from './agent-client';
import type { NodeRelayMode } from '../types';
import { readProxyConfig } from './proxy-health';
import { withRetry } from './retry';

/**
 * 串行逐块上传的主要开销是每块一次完整 HTTP 往返（中转链路还要过 PHP 反代两跳），
 * 吞吐上限 ≈ 块大小 ÷ 单块往返耗时，因此块越大吞吐越高。上限取值的两条约束：
 * - 中转：1MB 请求在中转机上秒级完成，数据仍常驻中转机内存（规避磁盘 I/O 与 504 挂起超时）；
 *   且 /api/fileraw 分块在 agent 端为幂等落盘，失败块可安全重试，单块失败半径可控。
 * - 直连：2MB 已长期验证稳定，维持不动。
 */
const UPLOAD_CHUNK_PROXY = 1 * 1024 * 1024;
const UPLOAD_CHUNK_DIRECT = 2 * 1024 * 1024;

/**
 * 按节点级中转模式与全局中转开关返回当前应使用的上传分块大小（字节）。
 * 节点级模式优先（force 必过中转返回 1MB、direct 必直连返回 2MB），
 * auto/缺省跟随全局中转开关：开启中转返回 1MB，直连返回 2MB。
 * 依据必须与 agent-client 实际选路一致，否则大文件分块会以直连块大小压向中转链路（504 风险）。
 */
export function getUploadChunkSize(relayMode?: NodeRelayMode): number {
  if (relayMode === 'force') return UPLOAD_CHUNK_PROXY;
  if (relayMode === 'direct') return UPLOAD_CHUNK_DIRECT;
  try {
    if (typeof window !== 'undefined') {
      if (readProxyConfig()?.enabled) {
        return UPLOAD_CHUNK_PROXY;
      }
    }
  } catch (e) {
    console.error('[Upload Chunk] 嗅探全局中转配置状态受限:', e);
  }
  return UPLOAD_CHUNK_DIRECT;
}

/** 裸流分块最大重试次数（不含首次尝试） */
const RAW_CHUNK_MAX_RETRIES = 2;
/** 每次重试前的等待间隔（毫秒），给中转线路喘息时间 */
const RAW_CHUNK_RETRY_DELAY_MS = 1000;

/**
 * /api/fileraw 裸流分块重试执行器：失败自动重试至多 RAW_CHUNK_MAX_RETRIES 次，仍失败则原样抛出。
 * 🔥 安全前提（已核实 Kisama_agent 四条轨道 go/py/js/java）：agent 将每块写入
 * .upload_chunks 暂存文件 chunk_N（重复块覆盖写），收齐后按索引顺序合并 ——
 * 重复/乱序投递不会重复追加，超时中止的块重试不会损坏文件。
 * 每次重试会重新经过 pickProxyTunnel 随机盲选，天然更换中转线路。
 */
export function withRawChunkRetry<T>(attempt: () => Promise<T>): Promise<T> {
  return withRetry(attempt, { retries: RAW_CHUNK_MAX_RETRIES, delayMs: RAW_CHUNK_RETRY_DELAY_MS });
}

/**
 * 智能相对路径解构提取算法
 * 将形如 "./dist/core/index.js" 精准切分为 { path: "./dist/core/", filename: "index.js" }
 */
export function parsePathAndFilename(fullPath: string): { path: string; filename: string } {
  let normalized = fullPath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash === -1) {
    return { path: './', filename: fullPath };
  }
  let path = normalized.substring(0, lastSlash + 1);
  let filename = normalized.substring(lastSlash + 1);
  // 绝对路径（Unix / Windows 盘符 / UNC）与根外相对路径（'../' 前导）保持原样：
  // 管理器升级 staging 为绝对路径，补成 './C:/...' 会让 Windows 节点上传落错位置；
  // 根外路径补 './' 虽可归一化，但保留 '../' 形态更贴近面板显示路径。
  const isAbsolute = path.startsWith('/') || /^[A-Za-z]:\//.test(path);
  if (!path.startsWith('./') && !path.startsWith('../') && !isAbsolute) {
    path = './' + path;
  }
  return { path, filename };
}

export interface UploadProgressPayload {
  filename: string;
  currentChunk: number;
  totalChunks: number;
  progress: number;
  /** 本分块字节数（速度统计用） */
  chunkBytes?: number;
  /** 本分块耗时毫秒（速度统计用） */
  chunkMs?: number;
}

function uploadErrorMessage(response: FileUploadRawResponse, fallback: string): string {
  const primary = response.message || response.error || fallback;
  const reason = response.reason?.trim();
  return reason && !primary.includes(reason) ? `${primary}（${reason}）` : primary;
}

export function assertUploadResponse(response: FileUploadRawResponse, isFinal: boolean, fallback = '上传失败'): void {
  if (!response || typeof response !== 'object') {
    throw new Error(fallback);
  }
  if (response.status !== 'ok') {
    throw new Error(uploadErrorMessage(response, fallback));
  }
  if (isFinal && response.completed !== true) {
    throw new Error(uploadErrorMessage(response, '上传未完成：代理端未确认最终写入'));
  }
}

/**
 * 🚀 高可用自适应裸流分块上传引擎（/api/fileraw）
 * 小文件走闪传单包，大文件按 getUploadChunkSize() 切片串行投递。
 */
export async function uploadFileInChunks(
  client: AgentClient,
  targetFullPath: string,
  fileBlob: Blob,
  onProgress?: (payload: UploadProgressPayload) => void
): Promise<void> {
  const totalSize = fileBlob.size;
  const { path, filename } = parsePathAndFilename(targetFullPath);
  // 分块大小与客户端实际选路对齐（节点级 relayMode 优先于全局开关）
  const currentChunkSize = getUploadChunkSize(client.relayMode);

  if (totalSize <= currentChunkSize) {
    // 【小文件闪传模式】
    const startTime = performance.now();
    // 🚀 裸字节一次性直传
    const res = await client.uploadFileRaw({ path, filename, content: fileBlob });
    assertUploadResponse(res, true, '裸流直传异常');
    onProgress?.({
      filename,
      currentChunk: 1,
      totalChunks: 1,
      progress: 100,
      chunkBytes: totalSize,
      chunkMs: performance.now() - startTime
    });
  } else {
    // 【大文件分块级联模式】
    const totalChunks = Math.ceil(totalSize / currentChunkSize);
    let uploadedBytes = 0;

    for (let i = 0; i < totalChunks; i++) {
      const start = i * currentChunkSize;
      const end = Math.min(start + currentChunkSize, totalSize);

      const chunkBlob = fileBlob.slice(start, end); // 毫秒级内核快速切片
      const segmentSize = end - start;
      const startTime = performance.now();

      // 🚀 裸字节切片直接倾倒至 /api/fileraw（agent 端幂等落盘，失败可安全重试）
      const res = await withRawChunkRetry(() =>
        client.uploadFileRaw({
          path,
          filename,
          content: chunkBlob, // 1:1 纯净投递原始 Blob
          chunk_id: i,
          total_chunks: totalChunks
        })
      );
      assertUploadResponse(res, i === totalChunks - 1, `第 ${i + 1} 块裸流分片传输失败`);

      uploadedBytes += segmentSize;
      if (onProgress) {
        const progress = Math.round((uploadedBytes / totalSize) * 100);
        onProgress({
          filename,
          currentChunk: i + 1,
          totalChunks,
          progress,
          chunkBytes: segmentSize,
          chunkMs: performance.now() - startTime
        });
      }
    }
  }
}
