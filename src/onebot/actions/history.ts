import { Type } from '@sinclair/typebox';
import type { ActionContext, ActionDefinition } from './registry.ts';
import { GroupIdSchema, UserIdSchema } from './registry.ts';
import { ActionError, RETCODE } from '../types.ts';
import { shapeMessage } from '../message-fields.ts';
import type { InboundMessage } from '../../core/model.ts';

export function historyMessage(message: InboundMessage, context: ActionContext): Record<string, unknown> {
  const ob11Id = context.messageIds.register(message.messageId, message.scene, message.peer.id);
  context.messages.save({
    account: context.account(), ob11Id, nativeId: message.messageId, nativeSeq: message.seq,
    scene: message.scene, peerId: message.peer.id, peerName: message.peer.name,
    senderId: message.sender.id, senderName: message.sender.name, senderCard: message.sender.card,
    senderRole: message.sender.role, time: message.time, self: message.self, segments: message.segments,
  });
  return shapeMessage({ ob11Id, nativeId: message.messageId, nativeSeq: message.seq,
    scene: message.scene, peerId: message.peer.id, peerName: message.peer.name,
    senderId: message.sender.id, senderName: message.sender.name, senderCard: message.sender.card,
    senderRole: message.sender.role, selfId: context.selfId(), time: message.time,
    segments: message.segments, format: context.config.messagePostFormat }, context);
}

function historyAction(name: string, scene: 'private' | 'group'): ActionDefinition {
  return {
    name, description: scene === 'group' ? '查询群历史消息' : '查询私聊历史消息', requires: ['history'],
    params: Type.Object({
      ...(scene === 'group' ? { group_id: GroupIdSchema } : { user_id: UserIdSchema }),
      count: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
      direction: Type.Optional(Type.Union([Type.Literal('before'), Type.Literal('after')])),
      message_id: Type.Optional(Type.Integer({ minimum: 1 })),
      message_seq: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
    }),
    async handle(params, context) {
      if (!context.driver.historyPage) throw new ActionError('历史查询不可用', RETCODE.unsupported);
      const peerId = String(scene === 'group' ? params.group_id : params.user_id);
      const account = context.account();
      if (params.cursor && (params.message_id !== undefined || params.message_seq !== undefined))
        throw new ActionError('cursor 不可与消息起点同时指定', RETCODE.badParam);
      if (params.limit !== undefined && params.count !== undefined && params.limit !== params.count)
        throw new ActionError('limit 与 count 不一致', RETCODE.badParam);
      let anchor: string | undefined;
      if (params.message_id !== undefined) {
        const resolved = context.messageIds.resolve(Number(params.message_id));
        if (!resolved || resolved.scene !== scene || resolved.peerId !== peerId)
          throw new ActionError('历史起点不存在或不属于该会话', RETCODE.notFound);
        anchor = resolved.nativeId;
      }
      if (anchor && params.message_seq !== undefined) throw new ActionError('message_id 和 message_seq 不可同时指定', RETCODE.badParam);
      const page = await context.driver.historyPage({ scene, peerId, anchor,
        anchorSeq: params.message_seq === undefined ? undefined : String(params.message_seq), limit: Number(params.limit ?? params.count ?? 20),
        cursor: typeof params.cursor === 'string' ? params.cursor : undefined,
        direction: params.direction === 'before' || params.direction === 'after' ? params.direction : undefined });
      if (account !== context.account()) throw new ActionError('历史查询期间账号已变化', RETCODE.server, { code: 'BRIDGE_ACCOUNT_SWITCHED' });
      return { messages: page.messages.map(message => historyMessage(message, context)), has_more: page.hasMore, next_cursor: page.nextCursor ?? null };
    },
  };
}
export const historyActions = [
  historyAction('get_group_msg_history', 'group'),
  historyAction('get_friend_msg_history', 'private'),
  historyAction('get_private_msg_history', 'private'),
];
