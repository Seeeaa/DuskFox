import { Type } from '@sinclair/typebox';
import type { ActionDefinition } from './registry.ts';
import { GroupIdSchema, UserIdSchema, MessageIdSchema } from './registry.ts';
import { ActionError, RETCODE } from '../types.ts';

function pokeAction(name: string, scene?: 'private' | 'group'): ActionDefinition {
  return {
    name, description: '戳一戳指定用户', outbound: true,
    params: Type.Object({ user_id: UserIdSchema, group_id: Type.Optional(GroupIdSchema) }),
    async handle(params, context) {
      const kind = scene || (params.group_id ? 'group' : 'private');
      if (!context.driver.poke || !context.driver.capabilities[kind === 'group' ? 'pokeGroup' : 'pokePrivate'])
        throw new ActionError('当前会话不支持戳一戳', RETCODE.unsupported);
      if (kind === 'group' && !params.group_id) throw new ActionError('缺少 group_id', RETCODE.badParam);
      await context.driver.poke(kind, String(kind === 'group' ? params.group_id : params.user_id), String(params.user_id), context.sendRequest);
      return null;
    },
  };
}
const reactionAction: ActionDefinition = {
  name: 'set_msg_emoji_like', description: '添加或移除消息表情回应', outbound: true, requires: ['reactionSend'],
  params: Type.Object({ message_id: MessageIdSchema, emoji_id: Type.String({ pattern: '^[0-9]{1,20}$' }),
    set: Type.Optional(Type.Boolean({ default: true })), emoji_type: Type.Optional(Type.Union([Type.Literal('1'), Type.Literal('2')])) }),
  async handle(params, context) {
    if (!context.driver.setReaction) throw new ActionError('表情回应不可用', RETCODE.unsupported);
    const message = context.messageIds.resolve(Number(params.message_id));
    if (!message) throw new ActionError('消息 ID 已过期', RETCODE.notFound);
    await context.driver.setReaction({ scene: message.scene, peerId: message.peerId, nativeId: message.nativeId,
      emojiId: String(params.emoji_id), set: params.set !== false,
      emojiType: typeof params.emoji_type === 'string' ? params.emoji_type : undefined }, context.sendRequest);
    return null;
  },
};
export const interactionActions = [reactionAction, pokeAction('send_poke'), pokeAction('friend_poke', 'private'), pokeAction('group_poke', 'group')];
