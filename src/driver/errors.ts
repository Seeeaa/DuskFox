/**
 * Driver-facing error codes.
 *
 * Mirror of `runtime/bridge/kernel/errors.cjs`. Fox branches on these codes,
 * never on the remote Chinese message: the runtime may reword copy, but a code
 * is part of the contract. `SEND_RESULT_UNKNOWN` means the message may already
 * be delivered and must not be retried automatically.
 */
export const DRIVER_CODES = {
  NOT_LOGGED_IN: 'BRIDGE_NOT_LOGGED_IN',
  MESSAGE_SERVICE_UNAVAILABLE: 'BRIDGE_MESSAGE_SERVICE_UNAVAILABLE',
  FORBIDDEN: 'BRIDGE_FORBIDDEN',
  UNSUPPORTED: 'BRIDGE_UNSUPPORTED',
  NOT_FOUND: 'BRIDGE_NOT_FOUND',
  MEDIA_NOT_READY: 'BRIDGE_MEDIA_NOT_READY',
  ACCOUNT_MISMATCH: 'BRIDGE_ACCOUNT_MISMATCH',
  ACCOUNT_SWITCHED: 'BRIDGE_ACCOUNT_SWITCHED',
  SEND_FAILED: 'BRIDGE_SEND_FAILED',
  SEND_NOT_SUBMITTED: 'SEND_NOT_SUBMITTED',
  SEND_RESULT_UNKNOWN: 'SEND_RESULT_UNKNOWN',
  RECALL_FAILED: 'BRIDGE_RECALL_FAILED',
  QUEUE_EXPIRED: 'OUTBOUND_QUEUE_EXPIRED',
  QUIET_HOURS: 'OUTBOUND_QUIET_HOURS',
  RANDOM_IDLE: 'OUTBOUND_RANDOM_IDLE',
  TIMEOUT: 'BRIDGE_TIMEOUT',
  UNREACHABLE: 'BRIDGE_UNREACHABLE',
  HTTP_ERROR: 'BRIDGE_HTTP_ERROR',
  BAD_REQUEST: 'BRIDGE_BAD_REQUEST',
  INTERNAL: 'BRIDGE_INTERNAL',
} as const;

export type DriverErrorCode = (typeof DRIVER_CODES)[keyof typeof DRIVER_CODES];

export class DriverError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(
    code: string,
    message: string,
    options: { statusCode?: number; retryable?: boolean; details?: Readonly<Record<string, unknown>>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'DriverError';
    this.code = code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable === true;
    const submission = code === DRIVER_CODES.SEND_RESULT_UNKNOWN ? 'unknown'
      : code === DRIVER_CODES.SEND_FAILED ? 'rejected'
        : [DRIVER_CODES.SEND_NOT_SUBMITTED, DRIVER_CODES.QUEUE_EXPIRED].some(value => value === code) ? 'not_submitted' : undefined;
    this.details = { ...(submission ? { submission } : {}), ...options.details };
  }
}

/** Stable code for anything thrown by a driver; empty for unrelated errors. */
export function driverErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

export function isSendUnknown(error: unknown): boolean {
  return driverErrorCode(error) === DRIVER_CODES.SEND_RESULT_UNKNOWN;
}

export function isDriverError(error: unknown): error is DriverError {
  return error instanceof DriverError;
}
