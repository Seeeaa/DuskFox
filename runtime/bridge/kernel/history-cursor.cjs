"use strict";
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { BridgeError, CODES } = require('./errors.cjs');
class HistoryCursor {
  constructor() { this.secret = randomBytes(32); }
  sign(scope, message) {
    const tuple = [1, scope.account, scope.generation, scope.scene, scope.peerId,
      scope.direction, String(message.msgId), String(message.msgSeq || ''), Date.now() + 15 * 60_000];
    const payload = Buffer.from(JSON.stringify(tuple)).toString('base64url');
    return payload + '.' + createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
  read(value, scope) {
    const bad = () => new BridgeError(CODES.BAD_REQUEST, 'HISTORY_CURSOR_INVALID: 游标无效、已过期或不属于该账号/会话/方向');
    try {
      if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw bad();
      const [payload, signature] = value.split('.');
      const expected = createHmac('sha256', this.secret).update(payload).digest();
      const actual = Buffer.from(signature, 'base64url');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw bad();
      const tuple = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!Array.isArray(tuple) || tuple.length !== 9 || tuple[0] !== 1 || tuple[1] !== scope.account ||
          tuple[2] !== scope.generation || tuple[3] !== scope.scene || tuple[4] !== scope.peerId ||
          !['before', 'after'].includes(tuple[5]) || scope.direction && tuple[5] !== scope.direction ||
          !/^\d+$/.test(tuple[6]) || typeof tuple[7] !== 'string' || !Number.isSafeInteger(tuple[8]) || tuple[8] < Date.now()) throw bad();
      return { anchor: tuple[6], anchorSeq: tuple[7], direction: tuple[5] };
    } catch (error) { throw error instanceof BridgeError ? error : bad(); }
  }
}
module.exports = { HistoryCursor };
