import { SEND_BUDGET } from '../../core/model.ts';
import type { SendRequestContext } from '../../core/model.ts';
import { DriverError, DRIVER_CODES } from '../errors.ts';

/** Derive a stable code when an older runtime does not send one. */
function codeForStatus(status: number): string {
  if (status === 400) return DRIVER_CODES.BAD_REQUEST;
  if (status === 401) return DRIVER_CODES.NOT_LOGGED_IN;
  if (status === 403) return DRIVER_CODES.FORBIDDEN;
  if (status === 404) return DRIVER_CODES.NOT_FOUND;
  if (status === 409) return DRIVER_CODES.MEDIA_NOT_READY;
  if (status === 429) return DRIVER_CODES.QUEUE_EXPIRED;
  if (status === 501) return DRIVER_CODES.UNSUPPORTED;
  if (status === 503) return DRIVER_CODES.MESSAGE_SERVICE_UNAVAILABLE;
  if (status === 504) return DRIVER_CODES.TIMEOUT;
  return DRIVER_CODES.HTTP_ERROR;
}

/** HTTP transport has no account or login side effects. */
export class BridgeHttpError extends DriverError {
  /** Always present for HTTP failures; narrows the optional base field. */
  declare readonly statusCode: number;
  readonly remoteMessage: string;
  constructor(
    statusCode: number,
    remoteMessage: string,
    code?: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(code || codeForStatus(statusCode), `桥接服务返回 HTTP ${statusCode}${remoteMessage ? '：' + remoteMessage : ''}`, {
      statusCode,
      details, retryable: details.retryable === true,
    });
    this.name = 'BridgeHttpError';
    this.remoteMessage = remoteMessage;
  }
}

/**
 * Must match runtime `SEND_BUDGET.transportMs` and stay below the OneBot action
 * timeout (130s) while remaining above queue+operation (20s+100s) so the
 * bridge can answer with a code instead of being aborted mid-flight.
 */
export const SEND_TRANSPORT_TIMEOUT_MS = SEND_BUDGET.transportMs;

export class BridgeTransport {
  readonly endpoint: string;
  readonly token: string;
  readonly ownership?: () => Pick<SendRequestContext, 'account' | 'nativeGeneration' | 'instance'>;
  constructor(endpoint: string, token: string,
    ownership?: () => Pick<SendRequestContext, 'account' | 'nativeGeneration' | 'instance'>) {
    this.endpoint = endpoint;
    this.token = token;
    this.ownership = ownership;
  }
  async request<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown,
    request?: SendRequestContext): Promise<T> {
    const sending = path.startsWith('/api/send');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (request) headers['x-duskfox-deadline'] = String(request.deadline);
    const owner = request || (/^\/api\/(media|message|forward|history)(\?|\/|$)/.test(path) ? this.ownership?.() : undefined);
    if (owner?.account) headers['x-duskfox-account'] = owner.account;
    if (owner?.instance) headers['x-duskfox-instance'] = owner.instance;
    if (owner?.nativeGeneration !== undefined) headers['x-duskfox-account-generation'] = String(owner.nativeGeneration);
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (request && (request.cancelled || Date.now() >= request.deadline)) {
      throw new DriverError(DRIVER_CODES.SEND_NOT_SUBMITTED, '请求已过期，未向 bridge 提交', { retryable: true });
    }
    const fileDownload = path.startsWith('/api/media/probe') ||
      (path.startsWith('/api/media?') && new URL(path, 'http://bridge').searchParams.get('kind') === 'file');
    const timeoutMs = request ? Math.max(1, request.deadline + SEND_BUDGET.responseGraceMs - Date.now())
      : fileDownload ? 250_000 : sending || path.startsWith('/api/media') ? SEND_TRANSPORT_TIMEOUT_MS
        : path.startsWith('/api/forward') || path.startsWith('/api/message') ? 35_000
          : path.startsWith('/api/device') ? 15_000 : 5_000;
    try {
      if (request) request.handedOff = true;
      const response = await fetch(`${this.endpoint}${path}`, {
        method, headers, body: encoded, signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) {
        const details: Record<string, unknown> = {};
        for (const key of ['operation', 'rolledBack', 'backup', 'reason', 'rollbackError', 'retryable', 'submission']) {
          if (typeof payload?.[key] === 'string' || typeof payload?.[key] === 'boolean' || payload?.[key] === null) details[key] = payload[key];
        }
        const message = typeof payload?.error === 'string' ? payload.error : '';
        const detail = typeof payload?.detail === 'string' ? `（${payload.detail}）` : '';
        throw new BridgeHttpError(response.status, message + detail,
          typeof payload?.code === 'string' ? payload.code : undefined, details);
      }
      return payload as T;
    } catch (error) {
      if (error instanceof DriverError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (sending) {
        throw new DriverError(DRIVER_CODES.SEND_RESULT_UNKNOWN,
          `bridge 未返回完整发送结果，消息可能已送达；请勿自动重试（${reason}）`, { cause: error });
      }
      throw new DriverError(timedOut ? DRIVER_CODES.TIMEOUT : DRIVER_CODES.UNREACHABLE,
        `桥接请求失败：${this.endpoint}（${reason}）`, { cause: error });
    }
  }
}
