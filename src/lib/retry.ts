// src/lib/retry.ts
// 通用重试执行器（原先 useNodes.syncWithRetry、task-daemon 退却、
// upload-chunk.withRawChunkRetry 各写一份「失败立刻重试」内联逻辑）

export interface RetryOptions {
  /** 失败后的重试次数（不含首次尝试），默认 1 */
  retries?: number;
  /** 每次重试前的等待间隔（毫秒），默认 0（立刻重试） */
  delayMs?: number;
  /** 等待间隔按 2^attempt 指数退避 */
  backoff?: boolean;
  /** 每次重试前的回调（用于日志） */
  onRetry?: (error: unknown, attempt: number) => void;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * 通用重试：fn 失败后按配置重试至多 retries 次，仍失败则原样抛出最后一次错误
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 1;
  const delayMs = opts.delayMs ?? 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= retries) throw e;
      opts.onRetry?.(e, attempt + 1);
      if (delayMs > 0) await sleep(delayMs * (opts.backoff ? 2 ** attempt : 1));
    }
  }
}
