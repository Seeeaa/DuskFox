"use strict";
const { BridgeError, CODES } = require('./errors.cjs');
const { sendStep } = require('./timing.cjs');
const { pokeRequest, pokeResponse } = require('./poke.cjs');
class InteractionsDomain {
  constructor(ctx) { this.ctx = ctx; }
  get capabilities() {
    const service = this.ctx.state.msgService;
    const poke = process.env.QQ_BRIDGE_POKE_SEND !== '0' && typeof service?.sendSsoCmdReqByContend === 'function';
    return { pokePrivate: poke, pokeGroup: poke, reactionSend: typeof service?.setMsgEmojiLikes === 'function' };
  }
  async reaction(input) {
    const { state, kernel } = this.ctx;
    if (!this.capabilities.reactionSend) throw new BridgeError(CODES.UNSUPPORTED, '原生表情回应接口不可用');
    const emoji = String(input.emojiId || '');
    if (!/^\d{1,20}$/.test(emoji) || typeof input.set !== 'boolean') throw new BridgeError(CODES.BAD_REQUEST, 'emoji_id/set 无效');
    const message = await sendStep(state, input.requestContext, 8000, 0, () => kernel.getMessage(String(input.messageId)));
    if (!message) throw new BridgeError(CODES.NOT_FOUND, '表情回应的消息已过期');
    const peer = message.parentMsgPeer || { chatType: Number(message.chatType), peerUid: String(message.peerUid), guildId: '' };
    if ((peer.chatType === 2 ? 'group' : 'private') !== input.scene)
      throw new BridgeError(CODES.BAD_REQUEST, '表情回应的消息不属于该会话');
    const expectedPeer = input.scene === 'group' ? String(input.peerId) : await sendStep(state, input.requestContext, 3000, 0, () => kernel.resolveUid(input.peerId));
    if (String(peer.peerUid) !== expectedPeer) throw new BridgeError(CODES.BAD_REQUEST, '表情回应的 peer 不匹配');
    const seq = String(message.msgSeq || '');
    if (!/^\d+$/.test(seq) || seq === '0') throw new BridgeError(CODES.NOT_FOUND, '表情回应缺少原生序号');
    const result = await sendStep(state, input.requestContext, 8000, 0,
      () => state.msgService.setMsgEmojiLikes(peer, seq, emoji, String(input.emojiType || (emoji.length > 3 ? '2' : '1')), input.set), true);
    if (!result || typeof result.result !== 'number') throw new BridgeError(CODES.SEND_RESULT_UNKNOWN, '表情回应已提交，原生宿主未返回明确结果');
    if (result.result !== 0) throw new BridgeError(CODES.SEND_FAILED, String(result.errMsg || result.result));
    return { ok: true, submission: 'confirmed' };
  }
  async perform(input) {
    if (input.kind === 'reaction') return this.reaction(input);
    if (input.kind !== 'poke') throw new BridgeError(CODES.BAD_REQUEST, '未知互动动作');
    const { state } = this.ctx;
    if (!this.capabilities[input.scene === 'group' ? 'pokeGroup' : 'pokePrivate'])
      throw new BridgeError(CODES.UNSUPPORTED, '当前原生宿主不支持戳一戳提交');
    if (!['group', 'private'].includes(input.scene) || !/^[1-9]\d*$/.test(String(input.peerId)) || !/^[1-9]\d*$/.test(String(input.targetId)))
      throw new BridgeError(CODES.BAD_REQUEST, '互动会话或目标无效');
    const data = pokeRequest(input.scene, input.peerId, input.targetId);
    const response = await sendStep(state, input.requestContext, 8000, 0,
      () => state.msgService.sendSsoCmdReqByContend('OidbSvcTrpcTcp.0xED3_1', data), true);
    return pokeResponse(response);
  }
}
module.exports = { InteractionsDomain };
