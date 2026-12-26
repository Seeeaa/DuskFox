"use strict";
const { CODES, BridgeError } = require('./errors.cjs');
const { SEND_BUDGET, sendStep, rootOf } = require('./timing.cjs');

function snapshot(entry, phase, extra = {}) {
  return { operation: 'group-image-send', phase, correlation: entry.correlation,
    peer: entry.peer.peerUid, elapsedMs: Date.now() - entry.startedAt,
    messageId: entry.messageId || '', sendStatus: entry.sendStatus ?? null,
    ack: entry.ack ?? null, upload: entry.upload || null, ...extra };
}
function note(state, entry, phase, extra) {
  const value = snapshot(entry, phase, extra);
  state.probe.groupImageSend = value;
  console.log('[bridge:group-image] ' + JSON.stringify(value));
}
function stillOwned(state, entry) {
  return !state.stopped && state.loginSucceeded && String(state.uin) === entry.account && state.accountGeneration === entry.generation;
}
function samePeer(entry, message) {
  const peer = message.parentMsgPeer || message.peer || message;
  return (peer.chatType === undefined || Number(peer.chatType) === entry.peer.chatType) &&
    (!peer.peerUid || String(peer.peerUid) === entry.peer.peerUid);
}
function observeSendUpdate(ctx, message) {
  if (!message || typeof message !== 'object') return;
  const { state } = ctx;
  for (const entry of state.pendingNativeSends.values()) {
    const correlation = String(message.guildId || message.parentMsgPeer?.guildId || '');
    const matched = correlation === entry.correlation || entry.messageId && String(message.msgId) === entry.messageId;
    if (!matched || !samePeer(entry, message) || !stillOwned(state, entry) || entry.closed) continue;
    if (message.msgId && String(message.msgId) !== '0') entry.messageId = String(message.msgId);
    const status = Number.isInteger(message.sendStatus) ? message.sendStatus : null;
    entry.sendStatus = status;
    if (status === 0) {
      const reason = String(message.sendErrorMsg || message.errMsg || message.errStr || 'sendStatus=0');
      note(state, entry, 'native-rejected', { error: reason });
      entry.reject(new BridgeError(CODES.SEND_FAILED, 'QQ 群图片发送失败：' + reason, { details: { operation: 'group-image-send' } }));
    } else if ((status === 2 || status === 3) && entry.messageId) {
      entry.resolve({ ...message, msgId: entry.messageId, parentMsgPeer: { ...entry.peer, guildId: entry.correlation } });
    } else note(state, entry, 'native-status');
  }
}
function observeUpload(ctx, info, complete) {
  if (Array.isArray(info)) { for (const value of info) observeUpload(ctx, value, complete); return; }
  if (!info || typeof info !== 'object') return;
  const common = info.commonFileInfo || {};
  const identity = String(info.msgId || common.msgId || '');
  const correlation = String(info.guildId || common.guildId || '');
  const matched = [...ctx.state.pendingNativeSends.values()].find(entry =>
    !entry.closed && stillOwned(ctx.state, entry) && samePeer(entry, info) &&
    (correlation && correlation === entry.correlation || identity && (identity === entry.messageId || identity === entry.correlation)));
  const code = [info.fileErrCode, info.fileSrvErrCode, info.errCode, info.result]
    .map(Number).find(value => Number.isFinite(value) && value !== 0) || 0;
  const error = String(info.fileErrMsg || info.errMsg || info.errStr || info.clientMsg || '');
  const upload = { at: Date.now(), complete, code, error,
    messageId: identity, elementId: String(info.msgElementId || info.elementId || common.elemId || '') };
  // An uncorrelated transfer is diagnostic only; it cannot confirm or reject a send.
  if (!matched) {
    if (complete || code) ctx.state.probe.lastNativeUpload = upload;
    return;
  }
  matched.upload = upload;
  if (complete || code) note(ctx.state, matched, code ? 'upload-error' : 'upload-complete');
  if (code) matched.reject(new BridgeError(CODES.SEND_FAILED,
    'QQ 群图片上传失败 code=' + code + (error ? '：' + error : ''), { details: { operation: 'group-image-send' } }));
}
function observeSendError(ctx, messageId, peer, code, reason) {
  const identity = String(messageId || '');
  const error = String(reason || '');
  const matched = [...ctx.state.pendingNativeSends.values()].find(entry =>
    !entry.closed && stillOwned(ctx.state, entry) && peer && typeof peer === 'object' && samePeer(entry, peer) &&
    identity && (identity === entry.correlation || identity === entry.messageId));
  if (!matched) {
    ctx.state.probe.lastNativeSendError = { at: Date.now(), messageId: identity, code, error };
    return;
  }
  note(ctx.state, matched, 'native-send-error', { nativeCode: code, error });
  matched.reject(new BridgeError(CODES.SEND_FAILED, 'QQ 群图片发送错误 code=' + String(code) + '：' + error,
    { details: { operation: 'group-image-send' } }));
}
function cancelNativeSends(ctx, reason) {
  for (const entry of ctx.state.pendingNativeSends.values()) {
    entry.reject(new BridgeError(entry.request.submitted ? CODES.SEND_RESULT_UNKNOWN : CODES.SEND_NOT_SUBMITTED,
      reason, { details: { operation: 'group-image-send' } }));
  }
  ctx.state.pendingNativeSends.clear();
}

/** Use the native update callback as the terminal result, not a late sendMsg promise. */
async function sendGroupImages(ctx, peer, elements, request) {
  const { state } = ctx;
  const service = state.msgService;
  const session = state.session;
  const correlation = await sendStep(state, request, 3000, SEND_BUDGET.confirmMs, async () => {
    if (typeof service?.generateMsgUniqueId !== 'function' || typeof session?.getMSFService !== 'function')
      throw new BridgeError(CODES.UNSUPPORTED, '群图片发送需要原生消息关联 ID 接口');
    const time = await session.getMSFService().getServerTime();
    const id = String(await service.generateMsgUniqueId(peer.chatType, String(time)));
    if (!/^[1-9]\d*$/.test(id)) throw new BridgeError(CODES.INTERNAL, '原生消息关联 ID 无效');
    return id;
  });
  if (state.pendingNativeSends.has(correlation)) throw new BridgeError(CODES.INTERNAL, '原生消息关联 ID 冲突，未提交');
  const root = rootOf(request);
  if (service !== state.msgService || session !== state.session) throw new BridgeError(CODES.SEND_NOT_SUBMITTED, '群图片提交前原生服务已变化');
  let resolve, reject, complete;
  const finished = new Promise(done => { complete = done; });
  const receipt = new Promise((yes, no) => { resolve = yes; reject = no; });
  receipt.catch(() => {});
  const entry = { correlation, peer: { ...peer }, account: root.account, generation: root.generation,
    request, service, binding: state.messageBinding, finished, startedAt: Date.now(), closed: false, messageId: '', resolve, reject };
  state.pendingNativeSends.set(correlation, entry);
  try {
    const record = await sendStep(state, request, SEND_BUDGET.submitMs, SEND_BUDGET.confirmMs, () => {
      note(state, entry, 'submit', { images: elements.filter(value => value.picElement).length });
      // Register first: native callbacks may run before the direct call resolves.
      Promise.resolve(service.sendMsg('0', { ...peer, guildId: correlation }, elements, new Map()))
        .then(result => {
          if (entry.closed) return;
          entry.ack = typeof result?.result === 'number' ? result.result : null;
          if (typeof result?.result === 'number' && result.result !== 0) {
            const reason = String(result.errMsg || result.errStr || result.result);
            reject(new BridgeError(CODES.SEND_FAILED, 'QQ 群图片提交被拒绝：' + reason));
          } else {
            if (result?.result === 0 && result.msgId && String(result.msgId) !== '0') {
              entry.messageId = String(result.msgId);
              const cached = state.nativeMessages.get(entry.messageId);
              if (cached) observeSendUpdate(ctx, cached);
            }
            note(state, entry, 'ack-awaiting-native-status');
          }
        }, error => {
          if (!entry.closed) reject(new BridgeError(CODES.SEND_RESULT_UNKNOWN,
            'QQ 群图片调用异常：' + String(error?.message || error), { cause: error }));
        });
      return receipt;
    }, true);
    note(state, entry, 'confirmed', { messageId: String(record.msgId), source: 'native-update' });
    return record;
  } catch (error) {
    note(state, entry, 'failed', { code: error.code || CODES.INTERNAL, error: String(error.message || error) });
    if (error instanceof BridgeError) throw new BridgeError(error.code,
      error.message + ' [operation=group-image-send correlation=' + correlation + ' elapsedMs=' + (Date.now() - entry.startedAt) + ']',
      { cause: error, retryable: error.retryable, details: { ...error.details, operation: 'group-image-send' } });
    throw error;
  } finally {
    entry.closed = true;
    if (state.pendingNativeSends.get(correlation) === entry) state.pendingNativeSends.delete(correlation);
    complete();
  }
}
module.exports = { sendGroupImages, observeSendUpdate, observeUpload, observeSendError, cancelNativeSends };
