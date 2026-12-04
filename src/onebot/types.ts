/** OneBot v11 wire types. Kept structural so unknown fields round-trip. */

export type { Segment as Ob11Segment } from '../core/model.ts';
import type { Segment as Ob11Segment } from '../core/model.ts';

export type Ob11Message = string | Ob11Segment[];

export interface Ob11Response<T = unknown> {
  status: 'ok' | 'failed';
  retcode: number;
  data: T;
  message: string;
  wording: string;
  echo?: unknown;
  /** DuskFox business error extension; legacy v11 fields keep their meaning. */
  code?: string;
  retryable?: boolean;
  submission?: string;
}

export type TransportName = 'http' | 'websocket' | 'sse';

/** Post types defined by OneBot v11. */
export type Ob11PostType = 'message' | 'message_sent' | 'notice' | 'request' | 'meta_event';

export interface Ob11EventBase {
  readonly time: number;
  readonly self_id: number;
  readonly post_type: Ob11PostType;
  readonly [key: string]: unknown;
}

export interface Ob11Status {
  readonly online: boolean;
  readonly good: boolean;
}

/** Numeric return codes used by the action layer. */
export const RETCODE = {
  ok: 0,
  async: 1,
  badParam: 1400,
  unsupported: 1200,
  forbidden: 1403,
  notFound: 1404,
  /** DuskFox 专用：消息在，但媒体字节还没落到运行时本地，稍后重试即可。 */
  mediaNotReady: 1405,
  server: 1500,
  timeout: 100,
} as const;

export type Retcode = (typeof RETCODE)[keyof typeof RETCODE];

export class ActionError extends Error {
  readonly retcode: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly submission?: string;

  constructor(message: string, retcode: number = RETCODE.server,
    options: { code?: string; retryable?: boolean; submission?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ActionError';
    this.retcode = retcode;
    this.code = options.code || ({
      [RETCODE.badParam]: 'BRIDGE_BAD_REQUEST', [RETCODE.unsupported]: 'BRIDGE_UNSUPPORTED',
      [RETCODE.forbidden]: 'BRIDGE_FORBIDDEN', [RETCODE.notFound]: 'BRIDGE_NOT_FOUND',
      [RETCODE.mediaNotReady]: 'BRIDGE_MEDIA_NOT_READY',
    } as Record<number, string>)[retcode] || 'BRIDGE_INTERNAL';
    this.retryable = options.retryable === true;
    this.submission = options.submission || (this.code === 'SEND_RESULT_UNKNOWN' ? 'unknown'
      : this.code === 'SEND_NOT_SUBMITTED' || this.code === 'OUTBOUND_QUEUE_EXPIRED' ? 'not_submitted'
        : this.code === 'BRIDGE_SEND_FAILED' ? 'rejected' : undefined);
  }
}

export function okResponse<T>(data: T, echo?: unknown): Ob11Response<T> {
  const response: Ob11Response<T> = { status: 'ok', retcode: RETCODE.ok, data, message: '', wording: '', echo };
  return response;
}

export function failedResponse(error: unknown, echo?: unknown): Ob11Response<null> {
  const retcode = error instanceof ActionError ? error.retcode : RETCODE.server;
  const message = error instanceof Error ? error.message : String(error);
  return { status: 'failed', retcode, data: null, message, wording: message, echo,
    code: error instanceof ActionError ? error.code : 'BRIDGE_INTERNAL',
    retryable: error instanceof ActionError && error.retryable,
    ...(error instanceof ActionError && error.submission ? { submission: error.submission } : {}) };
}
