"use strict";
const { withTimeout, messageList } = require('./shared.cjs');
const { CODES, BridgeError } = require('./errors.cjs');

function compareMessages(a, b) {
  const left = String(a.msgSeq || a.msgId || '0');
  const right = String(b.msgSeq || b.msgId || '0');
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) return BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0;
  return Number(a.msgTime || 0) - Number(b.msgTime || 0) || String(a.msgId).localeCompare(String(b.msgId));
}

class HistoryDomain {
  constructor(ctx) { this.ctx = ctx; }
  get supported() {
    const service = this.ctx.state.msgService;
    return typeof service?.getAioFirstViewLatestMsgs === 'function' && typeof service?.getMsgsIncludeSelf === 'function';
  }
  async page(input) {
    const { kernel, state } = this.ctx;
    const account = String(kernel.uin || '');
    const generation = state.accountGeneration;
    const session = state.session;
    const check = () => {
      if (account !== String(kernel.uin || '') || generation !== state.accountGeneration || session !== state.session)
        throw new BridgeError(CODES.ACCOUNT_SWITCHED, '历史查询期间账号或会话已变化');
    };
    if (!this.supported) throw new BridgeError(CODES.UNSUPPORTED, '原生历史接口不可用');
    const limit = Number(input.limit ?? 20);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new BridgeError(CODES.BAD_REQUEST, 'limit 必须为 1..100');
    const scene = input.scene;
    const peerId = String(input.peerId || '');
    if (!['private', 'group'].includes(scene) || !/^[1-9]\d*$/.test(peerId)) throw new BridgeError(CODES.BAD_REQUEST, 'scene/peer_id 无效');
    const peer = { chatType: scene === 'group' ? 2 : 1,
      peerUid: scene === 'group' ? peerId : await kernel.resolveUid(peerId), guildId: '' };
    check();
    if (!peer.peerUid) throw new BridgeError(CODES.NOT_FOUND, '无法解析历史会话');
    const anchor = String(input.anchor || '');
    const seq = String(input.anchorSeq || '');
    if (anchor && !/^\d+$/.test(anchor) || seq && !/^\d+$/.test(seq)) throw new BridgeError(CODES.BAD_REQUEST, '历史 anchor/seq 必须为原生十进制字符串');
    const service = state.msgService;
    let result;
    if (seq && !anchor) {
      if (typeof service.getMsgsBySeqAndCount !== 'function') throw new BridgeError(CODES.UNSUPPORTED, '原生序号历史接口不可用');
      result = await withTimeout(service.getMsgsBySeqAndCount(peer, seq, limit + 2, true, false), 8000, 'history-by-seq');
    } else if (anchor) result = await withTimeout(service.getMsgsIncludeSelf(peer, anchor, limit + 2, false), 8000, 'history-by-id');
    else result = await withTimeout(service.getAioFirstViewLatestMsgs(peer, limit + 1), 8000, 'history-latest');
    check();
    if (typeof result?.result === 'number' && result.result !== 0) throw new BridgeError(CODES.INTERNAL, '历史查询失败: ' + (result.errMsg || result.result));
    const seen = new Set();
    const items = messageList(result).filter(message => {
      const id = String(message?.msgId || '');
      if (!id || seen.has(id)) return false;
      if (message.chatType !== undefined && Number(message.chatType) !== peer.chatType) return false;
      if (message.peerUid && String(message.peerUid) !== String(peer.peerUid)) return false;
      seen.add(id);
      if (input.includeAnchor !== true && (anchor && id === anchor || seq && String(message.msgSeq) === seq)) return false;
      return true;
    }).sort(compareMessages);
    const selected = items.slice(-limit);
    for (const message of selected) kernel.cacheMessage(message);
    return { messages: selected, anchor: String(selected[0]?.msgId || ''), hasMore: items.length > limit };
  }
}
module.exports = { HistoryDomain, compareMessages };
