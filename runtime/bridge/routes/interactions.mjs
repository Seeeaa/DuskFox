import { CODES, statusOf } from '../kernel/errors.cjs';
import { outboundContext } from './outbound-context.mjs';
export function createInteractionRoutes(context) {
  const route = kind => async ({ request, body, receivedAt, send }) => {
    if (!context.kernel.interact) return send(501, { code: CODES.UNSUPPORTED, error: '互动接口不可用' });
    try {
      const requestContext = outboundContext(context, request, receivedAt);
      const result = await context.kernel.interact({ kind, scene: body.scene,
        peerId: String(body.peer_id || ''), targetId: String(body.user_id || ''),
        messageId: String(body.message_id || ''), emojiId: String(body.emoji_id || ''),
        emojiType: body.emoji_type, set: body.set, requestContext });
      return send(200, result);
    } catch (error) { return send(statusOf(error), { code: error.code || CODES.INTERNAL,
      error: error.message, retryable: error.retryable === true, ...error.details }); }
  };
  return new Map([['POST /api/send/poke', route('poke')], ['POST /api/send/reaction', route('reaction')]]);
}
