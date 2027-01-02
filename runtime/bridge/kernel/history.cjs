"use strict";
const { withTimeout, messageList } = require('./shared.cjs');
const { HistoryCursor } = require('./history-cursor.cjs');
const { CODES, BridgeError } = require('./errors.cjs');

function compareMessages(a, b) {
  const left = String(a.msgSeq || a.msgId || '0');
  const right = String(b.msgSeq || b.msgId || '0');
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) return BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0;
  return Number(a.msgTime || 0) - Number(b.msgTime || 0) || String(a.msgId).localeCompare(String(b.msgId));
}

class HistoryDomain {
  constructor(ctx) { this.ctx = ctx; this.cursors = new HistoryCursor(); }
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
    const scope = { account, generation, scene, peerId, direction: input.direction };
    if (input.cursor && (input.anchor || input.anchorSeq)) throw new BridgeError(CODES.BAD_REQUEST, 'cursor 不可与 anchor/seq 同时指定');
    const continuation = input.cursor ? this.cursors.read(input.cursor, scope) : null;
    const direction = continuation?.direction || input.direction || 'before';
    if (!['before', 'after'].includes(direction)) throw new BridgeError(CODES.BAD_REQUEST, 'direction 必须为 before/after');
    scope.direction = direction;
    const anchor = String(continuation?.anchor || input.anchor || '').replace(/^0$/, '');
    const seq = String(continuation?.anchorSeq || input.anchorSeq || '').replace(/^0$/, '');
    if (direction === 'after' && !anchor && !seq) throw new BridgeError(CODES.BAD_REQUEST, '向后查询需要起点或 cursor');
    if (anchor && !/^\d+$/.test(anchor) || seq && !/^\d+$/.test(seq)) throw new BridgeError(CODES.BAD_REQUEST, '历史 anchor/seq 必须为原生十进制字符串');
    const service = state.msgService;
    let result;
    if (seq && !anchor) {
      if (typeof service.getMsgsBySeqAndCount !== 'function') throw new BridgeError(CODES.UNSUPPORTED, '原生序号历史接口不可用');
      result = await withTimeout(service.getMsgsBySeqAndCount(peer, seq, limit + 2, direction === 'before', false), 8000, 'history-by-seq');
    } else if (anchor) {
      // queryOrder=true reads older messages; output is sorted separately below.
      const queryOlder = direction === 'before';
      result = await withTimeout(service.getMsgsIncludeSelf(peer, anchor, limit + 2, queryOlder), 8000, 'history-by-id');
    } else result = await withTimeout(service.getAioFirstViewLatestMsgs(peer, limit + 1), 8000, 'history-latest');
    check();
    if (typeof result?.result === 'number' && result.result !== 0) throw new BridgeError(CODES.INTERNAL, '历史查询失败: ' + (result.errMsg || result.result));
    const raw = messageList(result);
    const boundary = anchor ? raw.find(item => String(item.msgId) === anchor) || state.nativeMessages.get(anchor) || state.metaByMsgId.get(anchor) : null;
    const boundarySeq = seq || String(boundary?.msgSeq || '');
    const seen = new Set();
    const items = raw.filter(message => {
      const id = String(message?.msgId || '');
      if (!id || seen.has(id)) return false;
      if (message.chatType !== undefined && Number(message.chatType) !== peer.chatType) return false;
      if (message.peerUid && String(message.peerUid) !== String(peer.peerUid)) return false;
      seen.add(id);
      if (anchor || seq) {
        const useSeq = boundarySeq && boundarySeq !== '0' && /^\d+$/.test(String(message.msgSeq || '')) && String(message.msgSeq) !== '0';
        const left = useSeq ? BigInt(message.msgSeq) : BigInt(id);
        const right = useSeq ? BigInt(boundarySeq) : anchor ? BigInt(anchor) : BigInt(seq);
        const include = !continuation && input.includeAnchor === true;
        if (direction === 'before' ? include ? left > right : left >= right : include ? left < right : left <= right) return false;
      }
      return true;
    }).sort(compareMessages);
    const selected = direction === 'before' ? items.slice(-limit) : items.slice(0, limit);
    for (const message of selected) kernel.cacheMessage(message);
    const edge = direction === 'before' ? selected[0] : selected[selected.length - 1];
    const hasMore = items.length > limit;
    return { messages: selected, anchor: String(edge?.msgId || ''), hasMore,
      nextCursor: hasMore && edge ? this.cursors.sign(scope, edge) : null };
  }
}
module.exports = { HistoryDomain, compareMessages };
