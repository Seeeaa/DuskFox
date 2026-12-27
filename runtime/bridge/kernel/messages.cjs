'use strict';
/** Explicit domain instance. Shared data lives in ctx.state; cross-domain calls use ctx.kernel. */
const { CHAT_PRIVATE, CHAT_GROUP, withTimeout, elementKind, messageList, replyId, parseReplyHandle, nativeForwardId } = require('./shared.cjs');
const { rememberedAccount } = require('./meta.cjs');
const { SEND_BUDGET, createSendContext, startSendContext, assertSendContext, sendStep, rootOf } = require('./timing.cjs');
const { sendGroupImages, observeSendUpdate, observeUpload, observeSendError, cancelNativeSends } = require('./send-receipts.cjs');
const { CODES, BridgeError, isTimeout } = require('./errors.cjs');

class MessagesDomain {
  constructor(ctx) {
    this.ctx = ctx;
  }

  observeSendUpdate(message) { observeSendUpdate(this.ctx, message); }
  observeSendError(...args) { observeSendError(this.ctx, ...args); }
  observeUpload(info, complete) { observeUpload(this.ctx, info, complete); }
  cancelPendingSends(reason) { cancelNativeSends(this.ctx, reason); }

  /** An index is released only after both native content and metadata expire. */
  releaseMessageContext(id) {
    const key = String(id || '');
    const state = this.ctx.state;
    if (!key || state.nativeMessages.has(key) || state.metaByMsgId.has(key)) return;
    state.peerByMsgId.delete(key);
    for (const [ownerKey, owner] of state.forwardOwners) {
      if (String(owner?.nativeId || '') === key) state.forwardOwners.delete(ownerKey);
    }
    for (const [target, source] of state.replySources) {
      if (String(source?.rootId || '') !== key) continue;
      state.replySources.delete(target);
      if (!state.nativeMessages.has(target) && !state.metaByMsgId.has(target)) state.peerByMsgId.delete(target);
    }
    const entries = new Set();
    for (const [mediaKey, entry] of state.mediaPaths) {
      if (mediaKey.startsWith('element:' + key + ':') || mediaKey === 'msg:' + key || mediaKey.startsWith('msg:' + key + ':')) entries.add(entry);
    }
    for (const [mediaKey, entry] of state.mediaPaths) if (entries.has(entry)) state.mediaPaths.delete(mediaKey);
  }

  evictNativeMessage(id) {
    this.ctx.state.nativeMessages.delete(String(id));
    this.releaseMessageContext(id);
  }

  evictMetaMessage(id) {
    this.ctx.state.metaByMsgId.delete(String(id));
    this.releaseMessageContext(id);
  }

  forgetMessage(id) {
    this.ctx.state.metaByMsgId.delete(String(id));
    this.evictNativeMessage(id);
  }

  trimMetaMessages() {
    const state = this.ctx.state;
    while (state.metaByMsgId.size > state.retention.meta) this.evictMetaMessage(state.metaByMsgId.keys().next().value);
  }

  #trimReplySources() {
    const state = this.ctx.state;
    while (state.replySources.size > state.retention.reply) {
      const oldest = state.replySources.keys().next();
      if (oldest.done) break;
      state.replySources.delete(oldest.value);
      if (!state.nativeMessages.has(oldest.value) && !state.metaByMsgId.has(oldest.value)) {
        state.peerByMsgId.delete(oldest.value);
      }
    }
  }

  #trimForwardOwners() {
    const state = this.ctx.state;
    while (state.forwardOwners.size > state.retention.forward) {
      const oldest = state.forwardOwners.keys().next();
      if (oldest.done) break;
      state.forwardOwners.delete(oldest.value);
    }
  }

  /** Cache history without publishing it; seed reply lookups from the referencing message. */
  cacheMessage(message) {
    const id = String(message?.msgId || '');
    if (!id) return message;
    this.ctx.state.nativeMessages.set(id, message);
    const peer = message.parentMsgPeer || {
      chatType: Number(message.chatType || CHAT_PRIVATE),
      peerUid: String(message.peerUid || ''),
      guildId: '',
    };
    if (peer.peerUid) this.ctx.state.peerByMsgId.set(id, peer);
    for (const element of message.elements || []) {
      const forwardId = nativeForwardId(element, id);
      if (forwardId) this.ctx.state.forwardOwners.set(forwardId, {
        nativeId: id, chatType: peer.chatType, peerUid: peer.peerUid, at: Date.now(),
      });
      const reply = element?.replyElement;
      if (!reply) continue;
      const target = replyId(message, reply);
      if (!target) continue;
      const sourcePeer = reply._replyMsgPeer || peer;
      this.ctx.state.replySources.set(target, {
        peer: sourcePeer, rootId: id,
        seq: String(reply.replayMsgSeq || ''),
        clientSeq: String(reply.replyMsgClientSeq || ''),
        time: String(reply.replyMsgTime || ''),
        senderUid: String(reply.senderUidStr || ''),
        senderUin: String(reply.senderUin || reply.senderUid || ''),
      });
      if (sourcePeer.peerUid) this.ctx.state.peerByMsgId.set(target, sourcePeer);
    }
    while (this.ctx.state.nativeMessages.size > this.ctx.state.retention.native) {
      this.evictNativeMessage(this.ctx.state.nativeMessages.keys().next().value);
    }
    this.#trimReplySources();
    this.#trimForwardOwners();
    return message;
  }

  onNativeMessage(message) {
    if (!message || message.isImportMsg === true) return;
    this.observeSendUpdate(message);
    // 任何真实入站消息都是"消息连接还活着"的证据。
    this.ctx.state.lastMsgAt = Date.now();
    const elements = Array.isArray(message.elements) ? message.elements : [];
    const nativeId = String(message.msgId || '');
    this.ctx.kernel.observeMessageReactions(message);
    this.cacheMessage(message);
    // 转发消息只带 resId（08 实测），先记下 resId 与所属消息/peer 的关系，
    // 否则 OneBot 用 resId 当 id 来查时会因为 getMessage(resId) 查不到而拿到空 peer。
    for (const element of elements) {
      const forward = element && element.multiForwardMsgElement;
      if (!forward) continue;
      this.ctx.state.forwardOwners.set(String(forward.resId || nativeId), {
        nativeId: String(message.msgId ?? ''),
        chatType: Number(message.chatType ?? 0),
        peerUid: String(message.peerUid ?? ''),
        at: Date.now(),
      });
    }
    // 发送回显：QQ 会把自己刚发出去的消息再回调一次，元素可能为空、senderUin=0。
    // 空回显既解析不出内容也不承载回执，直接丢弃；非空回显只做结构记录，不重复上报。
    // 自消息的“是否上报”只由这一处决定，后面不再有第二个入口。
    if (elements.length === 0) return;
    const selfUin = String(this.ctx.state.uin || '');
    const isSelfEcho = Boolean(selfUin && String(message.senderUin ?? '') === selfUin);
    if (isSelfEcho) {
      const types = elements.map((element) => String(element?.elementType ?? '?')).join(',');
      console.log(
        '[bridge] self-echo mid=' + String(message.msgId ?? '') +
        ' seq=' + String(message.msgSeq ?? '') +
        ' clientSeq=' + String(message.clientSeq ?? '') +
        ' types=' + types,
      );
      this.ctx.state.probe.selfEcho = {
        msgId: String(message.msgId ?? ''), at: Date.now(), types,
      };
      return;
    }
    const msgId = String(message.msgId ?? '');
    if (msgId) {
      // 同一条消息可能经多个回调重复到达：只发一次，避免机器人重复回复。
      if (this.ctx.state.metaByMsgId.has(msgId)) return;
      const meta = {
        msgId,
        msgSeq: String(message.msgSeq ?? ''),
        msgTime: String(message.msgTime ?? ''),
        senderUid: String(message.senderUid ?? ''),
        senderUidStr: String(message.senderUidStr ?? ''),
        senderUin: String(message.senderUin ?? ''),
        peerUid: String(message.peerUid ?? ''),
        chatType: message.chatType,
        account: String(this.ctx.state.uin || ''),
      };
      this.ctx.state.metaByMsgId.set(msgId, meta);
      this.ctx.state.peerByMsgId.set(msgId, { chatType: message.chatType, peerUid: meta.peerUid, guildId: '' });
      this.ctx.kernel.scheduleMetaFlush();
      this.trimMetaMessages();
      const uin = String(message.senderUin ?? '');
      const uid = String(message.senderUid ?? '');
      if (uin && uid) this.ctx.state.uinByUid.set(uid, uin);
      // 记录见过的群：内核 onGroupListUpdate 不推数据时，群列表退回这份缓存。
      if (Number(message.chatType) === 2 && /^\d{5,}$/.test(meta.peerUid)) {
        this.ctx.state.groupsSeen.set(meta.peerUid, this.ctx.state.groupsSeen.get(meta.peerUid) || '');
        this.ctx.kernel.warmGroupMembers(meta.peerUid);
      }
      const nick = String(message.sendMemberName || message.sendNickName || '');
      if (uin && nick) this.ctx.state.nickByUin.set(uin, nick);
    }
    this.ctx.kernel.rememberNativeShape(message);
    this.ctx.kernel.markOnline();
    this.ctx.state.emit({ type: 'message', native: message });
  }

  /**
     * 按 ID 查询消息（get_msg 的运行时回退）。
     * 【待实机验证】getMsgsByMsgId 的返回结构与 peer 是否必需。
     */
  async getMessage(msgId, peerHint) {
    const generation = this.ctx.state.accountGeneration;
    const assertOwner = () => {
      if (generation !== this.ctx.state.accountGeneration) throw new BridgeError(CODES.ACCOUNT_SWITCHED, '查询期间账号已切换');
    };
    const key = String(msgId);
    const handle = key.startsWith('dfr:') ? parseReplyHandle(key) : null;
    if (key.startsWith('dfr:') && !handle) return null;
    const cached = this.ctx.state.nativeMessages.get(key);
    if (cached) return cached;
    const service = this.ctx.state.msgService;
    if (!service) throw new BridgeError(CODES.MESSAGE_SERVICE_UNAVAILABLE, '消息服务不可用：QQ 消息服务尚未就绪');
    let source = this.ctx.state.replySources.get(key);
    if (!source && handle) {
      const root = this.ctx.state.nativeMessages.get(handle.rootId) || this.ctx.state.metaByMsgId.get(handle.rootId);
      const rootPeer = root?.parentMsgPeer || (root?.peerUid ? {
        chatType: Number(root.chatType), peerUid: String(root.peerUid), guildId: '',
      } : undefined);
      if (rootPeer) source = { peer: rootPeer, ...handle };
    }
    if (!source && handle && peerHint?.peerUid) {
      source = { peer: peerHint, ...handle };
    }
    const peer = source?.peer || this.ctx.state.peerByMsgId.get(key) || peerHint;
    if (!peer?.peerUid) return null;
    const errors = [];
    let successfulQueries = 0;
    const query = async (name, args) => {
      if (typeof service[name] !== 'function') return [];
      try {
        const raw = await withTimeout(service[name](...args), 4000, name);
        assertOwner();
        if (typeof raw?.result === 'number' && raw.result !== 0) {
          throw new Error(name + ' result=' + raw.result + ' ' + String(raw.errMsg || raw.errstr || ''));
        }
        successfulQueries++;
        return messageList(raw);
      } catch (error) {
        const detail = String(error?.message || error);
        if (error instanceof BridgeError && error.code === CODES.ACCOUNT_SWITCHED) throw error;
        errors.push(detail);
        this.ctx.state.probe.byMsgIdError = detail;
        return [];
      }
    };
    const keep = message => {
      message = {
        ...message,
        chatType: message.chatType || peer.chatType,
        peerUid: message.peerUid || peer.peerUid,
        senderUin: message.senderUin || source?.senderUin || '',
      };
      this.cacheMessage(message);
      this.ctx.state.nativeMessages.set(key, message);
      this.ctx.state.peerByMsgId.set(String(message.msgId), peer);
      return message;
    };
    if (!key.startsWith('dfr:')) {
      const direct = await query('getMsgsByMsgId', [peer, [key]]);
      const hit = direct.find(item => String(item.msgId) === key);
      if (hit) return keep(hit);
    }
    const seq = String(source?.seq || this.ctx.state.metaByMsgId.get(key)?.msgSeq || '');
    const bySeq = items => items.find(item => String(item.msgSeq) === seq);
    if (seq && seq !== '0') {
      const hit = bySeq(await query('getMsgsBySeqList', [peer, [seq]]));
      if (hit) return keep(hit);
      const page = bySeq(await query('getMsgsBySeqAndCount', [peer, seq, 1, true, true]));
      if (page) return keep(page);
    }
    if (source?.clientSeq && source.clientSeq !== '0' && source.time && source.time !== '0') {
      const items = await query('getMsgByClientSeqAndTime', [peer, source.clientSeq, source.time]);
      const hit = items.find(item => String(item.clientSeq) === source.clientSeq) || (items.length === 1 ? items[0] : null);
      if (hit) return keep(hit);
    }
    if (source?.rootId) {
      const replies = seq && seq !== '0'
        ? await query('getSourceOfReplyMsg', [peer, source.rootId, seq])
        : !key.startsWith('dfr:') ? await query('getSourceOfReplyMsgV2', [peer, source.rootId, key]) : [];
      const hit = replies.find(item => String(item.msgId) === key || (seq !== '0' && seq && String(item.msgSeq) === seq));
      if (hit) return keep(hit);
    }
    const view = await query('getAioFirstViewLatestMsgs', [peer, 20]);
    const recent = view.find(item => String(item.msgId) === key);
    if (recent) return keep(recent);
    if (!successfulQueries && errors.length) throw new Error('引用/消息查询失败：' + errors.join('；'));
    return null;
  }

  // ---------------------------------------------------------------- 发送

  peerOf(scene, peerId) {
    return scene === 'group'
      ? { chatType: CHAT_GROUP, peerUid: String(peerId), guildId: '' }
      : { chatType: CHAT_PRIVATE, peerUid: String(peerId), guildId: '' };
  }

  /** 读会话首屏最近消息；兼容几种返回外壳。 */
  async aioMessages(peer, count = 10, timeoutMs = 1200) {
    const service = this.ctx.state.msgService;
    if (!service || typeof service.getAioFirstViewLatestMsgs !== 'function') return null;
    let raw = null;
    try {
      raw = await withTimeout(service.getAioFirstViewLatestMsgs(peer, count), Math.max(1, Math.min(1200, timeoutMs)), 'getAioFirstViewLatestMsgs');
    } catch (error) {
      this.ctx.state.probe.aioLatestError = String(error?.message || error);
      return null;
    }
    return Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.messages)
        ? raw.messages
        : Array.isArray(raw?.msgList)
          ? raw.msgList
          : Array.isArray(raw?.result)
            ? raw.result
            : Array.isArray(raw?.result?.messages)
              ? raw.result.messages
              : Array.isArray(raw?.result?.msgList)
                ? raw.result.msgList
                : null;
  }

  /** 发送前水位：当前会话首屏里自己发出的最大 msgSeq。 */
  async selfSeqWatermark(peer) {
    const list = await this.aioMessages(peer, 10);
    if (!list || list.length === 0) return 0;
    const selfUin = String(this.ctx.state.uin || '');
    let max = 0;
    for (const item of list) {
      const uin = String(item?.senderUin ?? '');
      if (selfUin && uin && uin !== selfUin) continue;
      const seq = Number(item?.msgSeq ?? 0);
      if (seq > max) max = seq;
    }
    return max;
  }

  /**
     * 发送回执：sendMsg 只回 { result }，没有 msgId。
     * 发之前记下自己消息的 msgSeq 水位，发之后只认"比水位新、时间合理、段类型对得上"的那条，
     * 不会把上一条消息的 id 当成本次回执。认不出来就返回 null，由调用方按失败上报。
     * 【待实机验证】getAioFirstViewLatestMsgs 的返回字段与发送后可见时延。
     */
  async confirmSentMessage(peer, watermark, wantedKinds, textHint, startedAtSeconds,
    deadline = Date.now() + SEND_BUDGET.confirmMs, requestContext) {
    const selfUin = String(this.ctx.state.uin || '');
    // 认不出当前账号时不能比对发送者，宁可返回未知也不猜一条别人的消息。
    if (!selfUin) return null;
    let intervalMs = 200;
    while (Date.now() < deadline) {
      if (requestContext) assertSendContext(this.ctx.state, requestContext);
      const list = await this.aioMessages(peer, 20, deadline - Date.now());
      if (list && list.length > 0) {
        const candidates = list.filter((item) => {
          if (!item || !item.msgId) return false;
          if (String(item.senderUin ?? '') !== selfUin) return false;
          const seq = Number(item.msgSeq ?? 0);
          if (watermark > 0 && seq > 0 && seq <= watermark) return false;
          const seconds = Number(item.msgTime ?? 0);
          if (seconds > 0 && startedAtSeconds > 0 && seconds < startedAtSeconds - 5) return false;
          const kinds = new Set((Array.isArray(item.elements) ? item.elements : []).map(elementKind));
          for (const kind of wantedKinds) {
            if (!kinds.has(kind)) return false;
          }
          if (textHint) {
            const text = (Array.isArray(item.elements) ? item.elements : [])
              .map((element) => String(element?.textElement?.content ?? ''))
              .join('');
            if (text && !text.includes(textHint.slice(0, 12))) return false;
          }
          return true;
        });
        if (candidates.length === 1) return candidates[0];
        if (candidates.length > 1) {
          // 多条同时满足只说明回执歧义；挑“最新一条”就是猜，撤回/引用会指错。
          this.ctx.state.probe.sendAmbiguous = candidates.length;
          return null;
        }
        this.ctx.state.probe.aioLatestKeys = Object.keys(list[0] || {}).slice(0, 16);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
      intervalMs = Math.min(intervalMs * 2, 800);
    }
    return null;
  }

  async send({ scene, peerId, segments, nativeElements, requestContext }) {
    const request = requestContext || createSendContext(this.ctx.state);
    startSendContext(request);
    assertSendContext(this.ctx.state, request);
    const root = rootOf(request);
    if (!this.ctx.state.msgService) throw new BridgeError(CODES.MESSAGE_SERVICE_UNAVAILABLE, '消息服务不可用，消息未提交');
    const remembered = rememberedAccount();
    if (remembered && root.account !== remembered) throw new BridgeError(CODES.ACCOUNT_MISMATCH,
      '当前账号与既定机器人不符，消息未提交');
    if (!nativeElements && segments.some(segment => segment.type === 'forward')) {
      return this.ctx.kernel.sendForward({ scene, peerId, segments, requestContext: request });
    }
    const prepare = operation => sendStep(this.ctx.state, request, SEND_BUDGET.uploadMs, SEND_BUDGET.confirmMs, operation);
    const peerUid = scene === 'group' ? String(peerId) : await prepare(() => this.ctx.kernel.resolveUid(peerId));
    const elements = nativeElements || await prepare(() => this.ctx.kernel.toNativeElements(segments, scene, peerId));
    const peer = { chatType: scene === 'group' ? CHAT_GROUP : CHAT_PRIVATE, peerUid, guildId: '' };
    const wantedKinds = [...new Set(elements.map(elementKind))].filter(kind => kind && kind !== 'reply');
    const textHint = segments.filter(segment => segment?.type === 'text').map(segment => String(segment.data.text ?? '')).join('');
    const groupImages = scene === 'group' && elements.some(element => element.picElement);
    const watermark = groupImages ? 0 : await prepare(() => this.selfSeqWatermark(peer).catch(() => 0));
    const startedAtSeconds = Math.floor(Date.now() / 1000);
    this.ctx.state.timing.assertAllowed();
    let result, record = null;
    if (groupImages) {
      const sent = await sendGroupImages(this.ctx, peer, elements, request);
      result = { result: 0, msgId: String(sent.msgId) };
      if (Array.isArray(sent.elements) && sent.elements.length) record = sent;
    } else {
      result = await sendStep(this.ctx.state, request, SEND_BUDGET.submitMs, SEND_BUDGET.confirmMs,
        () => this.ctx.state.msgService.sendMsg('0', peer, elements, new Map()), true);
      if (!result || result.result !== 0) {
        throw new BridgeError(CODES.SEND_FAILED, '原生发送被明确拒绝：' + JSON.stringify(result));
      }
      if (!result.msgId) {
        assertSendContext(this.ctx.state, request);
        record = await this.confirmSentMessage(peer, watermark, wantedKinds, textHint, startedAtSeconds,
          Math.min(root.deadline, Date.now() + SEND_BUDGET.confirmMs), request);
      }
    }
    this.ctx.state.probe.sendResultKeys = Object.keys(result).slice(0, 12);
    const messageId = String(result.msgId || record?.msgId || '');
    if (!messageId) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, 'QQ 已接受消息但无法唯一确认回执；请勿自动重试');
    if (String(this.ctx.state.uin) !== root.account || (this.ctx.state.accountGeneration || 0) !== root.generation) {
      throw new BridgeError(CODES.ACCOUNT_SWITCHED, '原账号已确认发送，但账号已变化，不能登记到当前账号',
        { details: { submission: 'confirmed' } });
    }
    if (record) {
      this.cacheMessage(record);
      this.ctx.state.metaByMsgId.set(messageId, {
        msgId: messageId, msgSeq: String(record.msgSeq ?? ''), msgTime: String(record.msgTime ?? ''),
        senderUid: String(record.senderUid ?? ''), senderUidStr: String(record.senderUidStr ?? ''),
        senderUin: String(record.senderUin ?? root.account), peerUid: String(peer.peerUid), chatType: peer.chatType,
        account: root.account,
      });
      this.trimMetaMessages();
      this.ctx.kernel.scheduleMetaFlush();
    }
    this.ctx.state.peerByMsgId.set(messageId, peer);
    this.ctx.state.peerByMsgId.set('last:' + scene + ':' + String(peerId), peer);
    return { messageId };
  }

  async recall(messageId) {
    if (!this.ctx.state.msgService) {
      throw new BridgeError(CODES.MESSAGE_SERVICE_UNAVAILABLE, '消息服务不可用：QQ 消息服务尚未就绪');
    }
    // 撤回必须带原始 Peer；收消息和发消息时都会写入 peerByMsgId。
    const cached = this.ctx.state.nativeMessages.get(String(messageId)) || this.ctx.state.metaByMsgId.get(String(messageId));
    const peer = this.ctx.state.peerByMsgId.get(String(messageId)) || cached?.parentMsgPeer ||
      (cached?.peerUid ? { chatType: Number(cached.chatType), peerUid: String(cached.peerUid), guildId: '' } : undefined);
    if (!peer) {
      throw new BridgeError(CODES.NOT_FOUND, '该消息不属于当前账号的缓存（可能已超出保留窗口），无法撤回');
    }
    // 【待实机验证】recallMsg 的返回与确认事件。
    try {
      const result = await this.ctx.state.msgService.recallMsg(peer, [String(messageId)]);
      if (result && result.result !== undefined && result.result !== 0) {
        throw new BridgeError(CODES.RECALL_FAILED, '原生撤回被拒绝：result=' + result.result);
      }
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (isTimeout(error)) throw new BridgeError(CODES.TIMEOUT, '撤回等待原生回执超时，结果未知', { cause: error });
      throw new BridgeError(CODES.RECALL_FAILED, '撤回失败：' + String(error?.message || error), { cause: error });
    }
    return true;
  }
}

module.exports = { MessagesDomain };
