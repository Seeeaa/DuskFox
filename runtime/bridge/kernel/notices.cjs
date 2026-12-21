"use strict";
class NoticesDomain {
  constructor(ctx) { this.ctx = ctx; }
  emit(notice, key) {
    const { state, kernel } = this.ctx;
    if (!kernel.online) return;
    const identity = String(kernel.uin) + ':' + key;
    if (key && state.noticeSeen.has(identity)) return;
    if (key) state.noticeSeen.set(identity, Date.now());
    while (state.noticeSeen.size > 2048) state.noticeSeen.delete(state.noticeSeen.keys().next().value);
    state.emit({ type: 'notice', notice: { ...notice, self_id: Number(kernel.uin),
      time: Number(notice.time) > 0 ? Math.floor(Number(notice.time)) : Math.floor(Date.now() / 1000) } });
  }
  recall(chatType, peerUid, seq) {
    const { state, kernel } = this.ctx;
    const group = Number(chatType) === 2;
    const peer = String(peerUid || '');
    const nativeSeq = String(seq || '');
    const candidates = [...state.nativeMessages.values(), ...state.metaByMsgId.values()];
    const source = candidates.find(message => Number(message.chatType) === Number(chatType) &&
      String(message.peerUid) === peer && String(message.msgSeq) === nativeSeq);
    const user = String(source?.senderUin || kernel.uinOfUid(source?.senderUid || '') || '');
    this.emit({ post_type: 'notice', notice_type: group ? 'group_recall' : 'friend_recall',
      ...(group ? { group_id: Number(peer) || 0 } : {}), user_id: Number(user) || 0,
      operator_id: 0, message_id: String(source?.msgId || ''),
      native_seq: nativeSeq, ...(group ? {} : { peer_id: kernel.uinOfUid(peer) || peer }) },
      'recall:' + chatType + ':' + peer + ':' + nativeSeq);
  }
}
module.exports = { NoticesDomain };
