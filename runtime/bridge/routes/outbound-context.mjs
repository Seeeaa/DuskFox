import { SEND_BUDGET } from '../kernel/timing.cjs';
import { CODES, BridgeError } from '../kernel/errors.cjs';

export function outboundContext({ kernel, instance }, request, receivedAt) {
    const supplied = Number(request.headers['x-duskfox-deadline']);
    if (request.headers['x-duskfox-deadline'] !== undefined && (!Number.isSafeInteger(supplied) || supplied <= 0)) {
      throw new BridgeError(CODES.BAD_REQUEST, '发送截止时间必须为正整数毫秒时间戳');
    }
    const deadline = Math.min((receivedAt || Date.now()) + SEND_BUDGET.totalMs,
      Number.isFinite(supplied) && supplied > 0 ? supplied : Infinity);
    const owned = kernel.createSendContext?.(deadline);
    const expectedAccount = request.headers['x-duskfox-account'];
    const expectedGeneration = request.headers['x-duskfox-account-generation'];
    const expectedInstance = request.headers['x-duskfox-instance'];
    // Headers are preconditions, never a source for state.uin or the owner.
    if (owned && ((expectedAccount !== undefined && expectedAccount !== owned.account) ||
      (expectedGeneration !== undefined && Number(expectedGeneration) !== owned.generation) ||
      (expectedInstance !== undefined && expectedInstance !== instance))) {
      throw new BridgeError(CODES.ACCOUNT_SWITCHED, '请求的账号或运行时归属已失效，消息未提交',
        { details: { submission: 'not_submitted' } });
    }
    return owned;
  
}
