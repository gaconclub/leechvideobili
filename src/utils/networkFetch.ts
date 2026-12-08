export function isTransientNetworkError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').trim();
  if (!msg) return false;
  return (
    /NetworkError when attempting to fetch resource|Failed to fetch|Load failed|Network request failed|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_NETWORK_CHANGED|ECONNRESET|ECONNREFUSED|socket hang up|The operation was aborted/i.test(
      msg
    ) || ((err as any)?.name === 'TypeError' && /fetch|network/i.test(msg))
  );
}

export function formatFriendlyFetchError(err: unknown, fallbackMessage: string): string {
  if (isTransientNetworkError(err)) {
    return 'Không thể kết nối tới máy chủ (mạng gián đoạn, quá thời gian chờ hoặc máy chủ vừa khởi động lại). Vui lòng kiểm tra máy chủ đang chạy rồi thử lại sau vài giây.';
  }
  const msg = String((err as any)?.message || '').trim();
  return msg || fallbackMessage;
}

export interface FetchRetryOptions {
  retries?: number;
  baseDelayMs?: number;
  retryOnStatuses?: number[];
  onRetry?: (attempt: number, reason: 'network' | 'status') => void;
}

export async function fetchWithNetworkRetry(
  url: RequestInfo | URL,
  init?: RequestInit,
  options?: FetchRetryOptions
): Promise<Response> {
  const retries = Math.max(0, options?.retries ?? 2);
  const baseDelayMs = Math.max(300, options?.baseDelayMs ?? 1000);
  const retryOnStatuses = options?.retryOnStatuses ?? [502, 503, 504];

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, init);
      if (retryOnStatuses.includes(res.status) && attempt < retries) {
        options?.onRetry?.(attempt + 1, 'status');
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (isTransientNetworkError(err) && attempt < retries) {
        options?.onRetry?.(attempt + 1, 'network');
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Lỗi kết nối tới máy chủ');
}
