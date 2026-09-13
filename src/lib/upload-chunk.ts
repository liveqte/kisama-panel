// src/lib/upload-chunk.ts
// 上传链路共享内核：分块大小决策、裸流重试、路径切分、Base64 编码与
// 双通道分块上传引擎（FileManager.vue 文件管理器与 update.ts agent 自更新
// 两条上传链路共用，勿在调用方各自硬编码）
import type { AgentClient } from './agent-client';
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
 * ⚠️ 仅限 /api/fileraw；过期接口 /api/file 未按此核实，不得套用。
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
  if (!path.startsWith('./') && !path.startsWith('/')) {
    path = './' + path;
  }
  return { path, filename };
}

/**
 * 原生安全级 Blob 转义 Base64 助手
 * 利用 FileReader 的 C++ 级底层多线程加速，100% 免疫 TypedArray 带来的共享内存指针偏移 Bug
 */
export function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.substring(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('资产分块读取 Base64 编码失败'));
    reader.readAsDataURL(blob);
  });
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

/** 响应体带 status 字段时刚性校验（老版本 agent 可能不返回该字段，跳过校验保持兼容） */
const assertUploadOk = (res: unknown, fallback: string) => {
  if (res && typeof res === 'object' && 'status' in res && (res as any).status !== 'ok') {
    throw new Error((res as any)?.message || fallback);
  }
};

/**
 * 🚀 高可用自适应高性能双通道分块流式上传引擎
 * 内部自适应分流：useRaw 为 true 时流式投递纯净裸二进制字节，为 false 时平滑回落 Base64 文本编码。
 * 小文件走闪传单包，大文件按 getUploadChunkSize() 切片串行投递。
 */
export async function uploadFileInChunks(
  client: AgentClient,
  targetFullPath: string,
  fileBlob: Blob,
  useRaw: boolean, // 🚀 裸字节流直传控制标签
  onProgress?: (payload: UploadProgressPayload) => void
): Promise<void> {
  const totalSize = fileBlob.size;
  const { path, filename } = parsePathAndFilename(targetFullPath);
  // 分块大小与客户端实际选路对齐（节点级 relayMode 优先于全局开关）
  const currentChunkSize = getUploadChunkSize(client.relayMode);

  if (totalSize <= currentChunkSize) {
    // 【小文件闪传模式】
    const startTime = performance.now();
    if (useRaw) {
      // 🚀 裸字节一次性直传
      const res = await client.uploadFileRaw({ path, filename, content: fileBlob });
      assertUploadOk(res, '裸流直传异常');
    } else {
      // 兼容老版本：Base64 传统单包发送
      const base64Content = await readBlobAsBase64(fileBlob);
      const res = await client.uploadFile({ path, filename, content: base64Content });
      assertUploadOk(res, '服务器返回异常');
    }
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

      if (useRaw) {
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
        assertUploadOk(res, `第 ${i + 1} 块裸流分片传输失败`);
      } else {
        // 兼容老版本：切片转化为 Base64 字符串发送
        const base64Content = await readBlobAsBase64(chunkBlob);
        const res = await client.uploadFile({
          path,
          filename,
          content: base64Content,
          chunk_id: i,
          total_chunks: totalChunks
        });
        assertUploadOk(res, `第 ${i + 1} 块分片传输合并失败`);
      }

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
