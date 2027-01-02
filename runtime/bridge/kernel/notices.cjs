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
  observeReactions(message, report = false) {
    if (!Array.isArray(message.emojiLikesList) || !message.msgId) return;
    const state = this.ctx.state;
    const id = String(message.msgId);
    const previous = state.reactionFacts.get(id);
    const current = new Map(message.emojiLikesList.map(item => [String(item.emojiId), {
      count: Math.max(0, Number(item.likesCnt) || 0), type: String(item.emojiType || '') }]));
    state.reactionFacts.set(id, current);
    while (state.reactionFacts.size > state.retention.native) state.reactionFacts.delete(state.reactionFacts.keys().next().value);
    if (!previous || !report) return;
    for (const emoji of new Set([...previous.keys(), ...current.keys()])) {
      const before = previous.get(emoji)?.count || 0, after = current.get(emoji)?.count || 0;
      if (before === after) continue;
      const group = Number(message.chatType) === 2;
      this.emit({ post_type: 'notice', notice_type: group ? 'group_msg_emoji_like' : 'friend_msg_emoji_like',
        ...(group ? { group_id: Number(message.peerUid) } : { peer_id: this.identity(message.peerUid).id || String(message.peerUid) }),
        user_id: 0, message_id: id, native_seq: String(message.msgSeq || ''),
        likes: [{ emoji_id: emoji, count: Math.abs(after - before) }], is_add: after > before,
        time: Math.floor(Date.now() / 1000) });
    }
  }
  buddiesChanged(categories) {
    if (!Array.isArray(categories)) return;
    const state = this.ctx.state;
    const current = new Set();
    for (const category of categories) for (const buddy of Array.isArray(category.buddyList) ? category.buddyList : []) {
      const uid = String(buddy.uid || '');
      if (!uid) continue;
      current.add(uid);
      if (buddy.uin) {
        state.uinByUid.set(uid, String(buddy.uin)); state.uidByUin.set(String(buddy.uin), uid);
      }
      if (state.friendSnapshot && !state.friendSnapshot.has(uid)) this.emit({ post_type: 'notice', notice_type: 'friend_add',
        user_id: this.identity(buddy.uin || uid).id, user_uid: uid });
    }
    state.friendSnapshot = current;
  }
  identity(value) {
    const uid = String(value || '');
    return { id: /^\d+$/.test(uid) ? Number(uid) : Number(this.ctx.kernel.uinOfUid(uid)) || 0, uid };
  }
  invalidateMembers(group) {
    this.ctx.state.memberCacheVersions.set(String(group), (this.ctx.state.memberCacheVersions.get(String(group)) || 0) + 1);
    this.ctx.state.memberListCache.delete(String(group));
    this.ctx.state.memberWarmAt.delete(String(group));
  }
  membersChanged(groupCode, members, source) {
    if (!(members instanceof Map)) return;
    const group = String(groupCode);
    const state = this.ctx.state;
    // LOCAL is a cache snapshot, not a change notification or remote baseline.
    if (source === 0) {
      for (const item of members.values()) this.ctx.kernel.cacheMember(group + ':' + String(item.uin || ''), item);
      return;
    }
    for (const [uid, item] of members) {
      const key = group + ':' + uid;
      const previous = state.memberFacts.get(key);
      if (previous && [2, 3, 4].includes(Number(previous.role)) && [2, 3, 4].includes(Number(item.role)) && [3, 4].includes(Number(previous.role)) !== [3, 4].includes(Number(item.role))) {
        const user = this.identity(item.uin || uid);
        this.emit({ post_type: 'notice', notice_type: 'group_admin', group_id: Number(group),
          user_id: user.id, user_uid: String(uid), sub_type: [3, 4].includes(Number(item.role)) ? 'set' : 'unset' });
      }
      if (previous && typeof previous.cardName === 'string' && typeof item.cardName === 'string' && previous.cardName !== item.cardName) {
        const user = this.identity(item.uin || uid);
        this.emit({ post_type: 'notice', notice_type: 'group_card', group_id: Number(group), user_id: user.id,
          user_uid: String(uid), card_old: previous.cardName, card_new: item.cardName });
      }
      state.memberFacts.set(key, { ...previous, ...item });
      this.ctx.kernel.cacheMember(group + ':' + String(item.uin || ''), item);
    }
    while (state.memberFacts.size > 4096) state.memberFacts.delete(state.memberFacts.keys().next().value);
    this.invalidateMembers(group);
  }
  fromMessage(message) {
    const notices = [];
    for (const element of message.elements || []) {
      const xml = element.grayTipElement?.xmlElement;
      if (String(xml?.templId) === '10382') {
        const content = String(xml.content || '');
        const attribute = (tag, name) => content.match(new RegExp('<' + tag + '\\b[^>]*\\b' + name + '=["\'](\\d+)["\']'))?.[1] || '';
        const seq = attribute('url', 'msgseq'), emoji = attribute('face', 'id'), actor = attribute('qq', 'jp');
        if (seq && emoji) {
          const original = [...this.ctx.state.nativeMessages.values()].find(item =>
            Number(item.chatType) === Number(message.chatType) && String(item.peerUid) === String(message.peerUid) && String(item.msgSeq) === seq);
          const groupChat = Number(message.chatType) === 2;
          notices.push({ post_type: 'notice', notice_type: groupChat ? 'group_msg_emoji_like' : 'friend_msg_emoji_like',
            ...(groupChat ? { group_id: Number(message.peerUid) } : { peer_id: this.identity(message.peerUid).id || String(message.peerUid) }),
            user_id: Number(actor) || 0, message_id: String(original?.msgId || ''), native_seq: seq,
            likes: [{ emoji_id: emoji, count: 1 }], is_add: true, time: Number(message.msgTime) || Math.floor(Date.now() / 1000) });
        }
      }
      const json = element.grayTipElement?.jsonGrayTipElement;
      if (String(json?.busiId) === '1061') {
        try {
          const items = JSON.parse(json.jsonStr).items;
          const people = Array.isArray(items) ? items.filter(item => item?.uid) : [];
          if (people.length === 2) {
            const actor = this.identity(people[0].uid), target = this.identity(people[1].uid);
            const groupChat = Number(message.chatType) === 2;
            notices.push({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
              ...(groupChat ? { group_id: Number(message.peerUid) } : { peer_id: this.identity(message.peerUid).id || String(message.peerUid) }),
              user_id: actor.id, user_uid: actor.uid, target_id: target.id, target_uid: target.uid,
              time: Number(message.msgTime) || Math.floor(Date.now() / 1000) });
          }
        } catch (error) { this.ctx.state.probe.lastNoticeError = String(error.message); }
      }
      const group = element.grayTipElement?.groupElement;
      if (!group || Number(message.chatType) !== 2) continue;
      const target = this.identity(group.shutUp?.member?.uid || group.memberUid);
      const operator = this.identity(group.shutUp?.admin?.uid || group.adminUid);
      const common = { post_type: 'notice', group_id: Number(message.peerUid),
        user_id: target.id, user_uid: target.uid, operator_id: operator.id, operator_uid: operator.uid,
        time: Number(group.shutUp?.curTime || message.msgTime) || Math.floor(Date.now() / 1000) };
      let notice;
      if (Number(group.type) === 1) notice = { ...common, notice_type: 'group_increase', sub_type: group.adminUid ? 'invite' : 'approve' };
      if (Number(group.type) === 3) notice = { ...common, notice_type: 'group_decrease',
        sub_type: group.adminUid ? target.id === Number(this.ctx.kernel.uin) ? 'kick_me' : 'kick' : 'leave' };
      if (Number(group.type) === 8 && group.shutUp) notice = { ...common, notice_type: 'group_ban',
        duration: Math.max(0, Number(group.shutUp.duration) || 0), sub_type: Number(group.shutUp.duration) > 0 ? 'ban' : 'lift_ban' };
      if (!notice) continue;
      const key = 'gray:' + message.msgId + ':' + String(element.elementId || group.type);
      const identity = String(this.ctx.kernel.uin) + ':' + key;
      if (this.ctx.state.noticeSeen.has(identity)) continue;
      this.ctx.state.noticeSeen.set(identity, Date.now());
      notices.push({ ...notice, _source: key });
      this.invalidateMembers(message.peerUid);
    }
    const accepted = [];
    for (const notice of notices) {
      const key = notice._source || 'gray:' + message.msgId + ':' + notice.notice_type + ':' + (notice.sub_type || '') + ':' + (notice.native_seq || '') + ':' + JSON.stringify(notice.likes || []);
      const ownerKey = String(this.ctx.kernel.uin) + ':' + key;
      if (!notice._source && this.ctx.state.noticeSeen.has(ownerKey)) continue;
      this.ctx.state.noticeSeen.set(ownerKey, Date.now());
      const { _source, ...event } = notice;
      accepted.push(event);
    }
    while (this.ctx.state.noticeSeen.size > 2048) this.ctx.state.noticeSeen.delete(this.ctx.state.noticeSeen.keys().next().value);
    return accepted;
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
