'use strict';
const { CHAT_PRIVATE, CHAT_GROUP, withTimeout, elementKind } = require('./shared.cjs');
const { SEND_BUDGET, createSendContext, childSendContext, assertSendContext, sendStep, rootOf } = require('./timing.cjs');
const { CODES, BridgeError, isTimeout } = require('./errors.cjs');

/** Reuse QQ's native merge builder and native RichMedia upload; no receive-side media fetch. */
class ForwardDomain {
  constructor(ctx) { this.ctx = ctx; }

  async send({ scene, peerId, segments, requestContext }) {
    const request = requestContext || createSendContext(this.ctx.state);
    assertSendContext(this.ctx.state, request);
    const root = rootOf(request);
    const service = this.ctx.state.msgService;
    const native = () => {
      const current = this.ctx.state.msgService;
      if (!current) throw new BridgeError(CODES.MESSAGE_SERVICE_UNAVAILABLE, '消息服务不可用，消息未提交');
      return current;
    };
    const prepare = operation => sendStep(this.ctx.state, request, SEND_BUDGET.uploadMs, SEND_BUDGET.confirmMs, operation);
    const submit = (operation, context = request) => sendStep(this.ctx.state, context,
      SEND_BUDGET.submitMs, SEND_BUDGET.confirmMs, operation, true);
    if (!service) throw new BridgeError(CODES.MESSAGE_SERVICE_UNAVAILABLE, '消息服务不可用：QQ 消息服务尚未就绪');
    // 与普通发送共用一份时间预算：准备不要挤占提交，提交超时一律是“结果未知”。
    const deadline = root.deadline;
    if (segments.length !== 1 || segments[0].type !== 'forward') throw new BridgeError(CODES.BAD_REQUEST, '合并转发必须独立发送');
    const data = segments[0].data || {};
    let nodes = data.content || data.messages;
    if (!nodes && data.id) {
      const id = String(data.id);
      nodes = [{ type: 'node', data: { id: this.ctx.state.forwardOwners.get(id)?.nativeId || id } }];
    }
    if (!Array.isArray(nodes) || !nodes.length) throw new BridgeError(CODES.BAD_REQUEST, '合并转发节点不能为空');
    const resolved = [];
    for (const node of nodes) {
      const value = node?.type === 'node' ? node.data : node;
      if (!value || typeof value !== 'object') throw new BridgeError(CODES.BAD_REQUEST, 'node 必须是对象');
      if (value.id || value.message_id) {
        const id = String(value.id || value.message_id);
        let peer = value.source_peer;
        if (peer && peer.chatType === 1 && /^\d+$/.test(String(peer.peerUid))) {
          peer = { ...peer, peerUid: await prepare(() => this.ctx.kernel.resolveUid(peer.peerUid)) };
        }
        const raw = await prepare(() => this.ctx.kernel.getMessage(id, peer));
        if (!raw) throw new BridgeError(CODES.NOT_FOUND, '转发源消息不存在：' + id);
        resolved.push({ raw, data: value, peer: raw.parentMsgPeer || {
          chatType: Number(raw.chatType), peerUid: String(raw.peerUid), guildId: '',
        } });
      } else {
        const content = value.content || value.message;
        if (!Array.isArray(content) || !content.length) throw new BridgeError(CODES.BAD_REQUEST, '自定义 node.content 必须是非空消息段数组');
        if (content.some(segment => !['text', 'image'].includes(segment.type))) throw new BridgeError(CODES.BAD_REQUEST, '自定义转发节点支持 text/image');
        // Native staging produces authentic messages from the current account.
        const author = value.user_id ?? value.uin;
        if (author && String(author) !== String(this.ctx.state.uin)) {
          throw new Error('NATIVE_FORWARD_AUTHOR: 自定义节点 user_id 仅支持当前 QQ，当前值=' + this.ctx.state.uin);
        }
        resolved.push({ data: value, content });
      }
    }
    const samePeer = resolved.every(item => item.raw && item.peer.chatType === resolved[0].peer.chatType &&
      item.peer.peerUid === resolved[0].peer.peerUid);
    let sourcePeer;
    let ids;
    if (samePeer) {
      sourcePeer = resolved[0].peer;
      ids = resolved.map(item => String(item.raw.msgId));
    } else {
      const selfUin = root.account;
      const selfUid = await prepare(() => this.ctx.kernel.resolveUid(selfUin));
      sourcePeer = { chatType: CHAT_PRIVATE, peerUid: selfUid, guildId: '' };
      const selfKey = this.ctx.kernel.outboundKey('private', selfUin);
      const destinationKey = this.ctx.kernel.outboundKey(scene, peerId);
      const stage = async item => {
        assertSendContext(this.ctx.state, request);
        const itemRequest = childSendContext(request);
        if (!item.raw) {
          this.ctx.kernel.ensureStagingCapacity(selfUin, selfUid);
          const sent = await this.ctx.kernel.sendNative({ scene: 'private', peerId: selfUin, segments: item.content, requestContext: itemRequest });
          this.ctx.kernel.recordStaging(sent.messageId, selfUin, selfUid, 'custom');
          return sent.messageId;
        }
        if (item.peer.chatType === CHAT_PRIVATE && item.peer.peerUid === selfUid) return String(item.raw.msgId);
        this.ctx.kernel.ensureStagingCapacity(selfUin, selfUid);
        const watermark = await prepare(() => this.ctx.kernel.selfSeqWatermark(sourcePeer).catch(() => 0));
        const started = Math.floor(Date.now() / 1000);
        this.ctx.state.timing.assertAllowed();
        let result;
        try {
          result = await submit(() => native().forwardMsg([String(item.raw.msgId)], item.peer, [sourcePeer], new Map()), itemRequest);
        } catch (error) {
          if (isTimeout(error)) {
            throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '自聊转发暂存已提交但等待回执超时，结果未知（不要自动重试）', { cause: error });
          }
          throw error;
        }
        if (result?.result !== undefined && result.result !== 0) {
          throw new BridgeError(CODES.SEND_FAILED, 'forwardMsg 被拒绝：' + JSON.stringify(result));
        }
        const kinds = [...new Set(item.raw.elements.map(elementKind).filter(Boolean))];
        const record = result?.msgId ? null : await this.ctx.kernel.confirmSentMessage(sourcePeer, watermark, kinds, '', started, Math.min(deadline, Date.now() + SEND_BUDGET.confirmMs), itemRequest);
        const id = String(result?.msgId || record?.msgId || '');
        if (!id) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '自聊转发暂存已提交但未取得消息回执，结果未知');
        if (record) this.ctx.kernel.cacheMessage(record);
        this.ctx.kernel.recordStaging(id, selfUin, selfUid, 'forward');
        return id;
      };
      const stageBatch = async () => {
        const staged = [];
        for (const item of resolved) staged.push(await stage(item));
        return staged;
      };
      // Hold the self-chat queue for the whole batch. The target queue is already held by send().
      ids = await (selfKey === destinationKey ? stageBatch() : this.ctx.state.timing.run(selfKey, stageBatch, { requestContext: request, state: this.ctx.state }));
    }
    const customNames = resolved.some(item => !item.raw || item.data.nickname || item.data.name);
    if (typeof service.buildMultiForwardMsg === 'function' && (!customNames || typeof service.multiForwardMsgWithComment !== 'function')) {
      let result;
      try {
        result = await prepare(() => native().buildMultiForwardMsg({ srcMsgIds: ids, srcContact: sourcePeer }));
      } catch (error) {
        if (isTimeout(error)) {
          throw new BridgeError(CODES.SEND_NOT_SUBMITTED, '合并转发准备超时，消息尚未提交，可安全重发',
            { cause: error, retryable: true });
        }
        throw error;
      }
      if (result?.result !== undefined && result.result !== 0) {
        throw new BridgeError(CODES.SEND_FAILED, 'buildMultiForwardMsg 被拒绝：' + JSON.stringify(result));
      }
      const elements = result?.rspInfo?.elements;
      if (!Array.isArray(elements) || !elements.length) throw new BridgeError(CODES.INTERNAL, 'buildMultiForwardMsg 未返回 rspInfo.elements');
      return this.ctx.kernel.sendNative({ scene, peerId, segments: [], nativeElements: elements, requestContext: request });
    }
    // Older clients can send the merged record directly, with a per-node display name.
    const peerUid = scene === 'group' ? String(peerId) : await prepare(() => this.ctx.kernel.resolveUid(peerId));
    const destination = { chatType: scene === 'group' ? CHAT_GROUP : CHAT_PRIVATE, peerUid, guildId: '' };
    const watermark = await prepare(() => this.ctx.kernel.selfSeqWatermark(destination).catch(() => 0));
    const started = Math.floor(Date.now() / 1000);
    this.ctx.state.timing.assertAllowed();
    let result;
    if (typeof service.multiForwardMsgWithComment === 'function') {
      const info = ids.map((id, index) => ({
        msgId: id, senderShowName: String(resolved[index].data.nickname || resolved[index].data.name ||
          resolved[index].raw?.sendNickName || this.ctx.state.nick || ''),
      }));
      try {
        result = await submit(() => native().multiForwardMsgWithComment(info, sourcePeer, destination, [], new Map()));
      } catch (error) {
        if (isTimeout(error)) {
          throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '合并转发已提交但等待回执超时，结果未知（不要自动重试）', { cause: error });
        }
        throw error;
      }
    } else if (typeof service.multiForwardMsg === 'function') {
      try {
        result = await submit(() => native().multiForwardMsg(destination, sourcePeer, ids));
      } catch (error) {
        if (isTimeout(error)) {
          throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '合并转发已提交但等待回执超时，结果未知（不要自动重试）', { cause: error });
        }
        throw error;
      }
    } else throw new BridgeError(CODES.UNSUPPORTED, '客户端缺少 buildMultiForwardMsg/multiForwardMsg 原生接口');
    if (result?.result !== undefined && result.result !== 0) {
      throw new BridgeError(CODES.SEND_FAILED, 'multiForwardMsg 被拒绝：' + JSON.stringify(result));
    }
    const record = result?.msgId ? null : await this.ctx.kernel.confirmSentMessage(destination, watermark, ['forward'], '', started, Math.min(deadline, Date.now() + SEND_BUDGET.confirmMs), request);
    const id = String(result?.msgId || record?.msgId || '');
    if (!id) throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '合并转发已提交但未取得回执，结果未知');
    if (String(this.ctx.state.uin) !== root.account || (this.ctx.state.accountGeneration || 0) !== root.generation) {
      throw new BridgeError(CODES.ACCOUNT_SWITCHED, '原账号已确认转发，但账号已变化，不能登记到当前账号', { details: { submission: 'confirmed' } });
    }
    this.ctx.state.peerByMsgId.set(id, destination);
    if (record) this.ctx.kernel.cacheMessage(record);
    return { messageId: id };
  }
}

module.exports = { ForwardDomain };
