'use strict';

/**
 * Stable bridge error codes.
 *
 * Fox must branch on `code`, never on the Chinese message text: copy changes
 * between releases, codes do not. Keep this list in sync with
 * `src/driver/errors.ts` (the driver-facing mirror).
 */
const CODES = Object.freeze({
  BAD_REQUEST: 'BRIDGE_BAD_REQUEST',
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
  INTERNAL: 'BRIDGE_INTERNAL',
});

/** HTTP status used when a route has no more specific answer. */
const DEFAULT_STATUS = Object.freeze({
  [CODES.BAD_REQUEST]: 400,
  [CODES.NOT_LOGGED_IN]: 409,
  [CODES.MESSAGE_SERVICE_UNAVAILABLE]: 503,
  [CODES.FORBIDDEN]: 403,
  [CODES.UNSUPPORTED]: 501,
  [CODES.NOT_FOUND]: 404,
  [CODES.MEDIA_NOT_READY]: 409,
  [CODES.ACCOUNT_MISMATCH]: 403,
  [CODES.ACCOUNT_SWITCHED]: 409,
  [CODES.SEND_FAILED]: 502,
  [CODES.SEND_NOT_SUBMITTED]: 504,
  [CODES.SEND_RESULT_UNKNOWN]: 202,
  [CODES.RECALL_FAILED]: 502,
  [CODES.QUEUE_EXPIRED]: 429,
  [CODES.QUIET_HOURS]: 429,
  [CODES.RANDOM_IDLE]: 429,
  [CODES.TIMEOUT]: 504,
  [CODES.INTERNAL]: 502,
});

class BridgeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'BridgeError';
    this.code = code;
    this.statusCode = Number(options.statusCode) || DEFAULT_STATUS[code] || 502;
    this.retryable = options.retryable === true;
    const submission = this.code === CODES.SEND_RESULT_UNKNOWN ? 'unknown'
      : this.code === CODES.SEND_FAILED ? 'rejected'
        : [CODES.SEND_NOT_SUBMITTED, CODES.QUEUE_EXPIRED].includes(this.code) ? 'not_submitted' : undefined;
    this.details = { ...(submission ? { submission } : {}), ...options.details };
  }
}

function bridgeError(code, message, options) {
  return new BridgeError(code, message, options);
}

function isBridgeError(value) {
  return value instanceof BridgeError;
}

function codeOf(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return code;
}

function statusOf(error) {
  const explicit = Number(error && error.statusCode);
  if (Number.isFinite(explicit) && explicit >= 400 && explicit <= 599) return explicit;
  return DEFAULT_STATUS[codeOf(error)] || 502;
}

/** Native timeout errors get a distinct code at source, not by matching text. */
function isTimeout(error) {
  return Boolean(error) && (error.code === 'NATIVE_TIMEOUT' || error.name === 'TimeoutError');
}

module.exports = {
  CODES, DEFAULT_STATUS, BridgeError, bridgeError, isBridgeError, codeOf, statusOf, isTimeout,
};
