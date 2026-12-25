import { formatMessage, toCqString } from './segments.ts';
import type { Scene, Segment } from '../core/model.ts';
import type { MessageIdRegistry } from '../core/message-id.ts';
import type { MediaAccess } from './media.ts';

export function messageTimestamp(time: number, fallback: number): number {
  return Number.isFinite(time) && time > 0 ? Math.floor(time) : fallback;
}

/** real_id is always the OneBot short ID, on both events and get_msg. */
export function messageIdentityFields(input: { messageId: number; nativeSeq?: string }) {
  return {
    message_id: input.messageId,
    message_seq: input.messageId,
    real_id: input.messageId,
    real_seq: input.nativeSeq || input.messageId,
  };
}

/** Pure mapping: ownership and ID registration are outside this transform. */
export function mapReplyIds(segments: readonly Segment[], ids: ReadonlyMap<string, string>): Segment[] {
  return segments.map(segment => {
    if (segment.type !== 'reply') return segment;
    const id = ids.get(String(segment.data.id ?? ''));
    return id === undefined ? segment : { ...segment, data: { ...segment.data, id } };
  });
}

/** Existing OneBot effects are explicit here; no QQ calls or privately owned registry. */
export function prepareMessageSegments(
  input: { nativeId: string; scene: Scene; peerId: string; segments: readonly Segment[] },
  context?: { media?: MediaAccess; messageIds: MessageIdRegistry },
): readonly Segment[] {
  if (!context) return input.segments;
  const decorated = context.media?.decorate(input.nativeId, input.segments) || input.segments;
  const ids = new Map<string, string>();
  for (const segment of decorated) {
    if (segment.type !== 'reply') continue;
    const nativeId = String(segment.data.id ?? '');
    if (!nativeId || nativeId === '0' || ids.has(nativeId)) continue;
    ids.set(nativeId, String(context.messageIds.register(nativeId, input.scene, input.peerId)));
  }
  return mapReplyIds(decorated, ids);
}

export interface MessageShape {
  readonly ob11Id: number;
  readonly nativeId: string;
  readonly nativeSeq?: string;
  readonly selfId: number;
  readonly scene: Scene;
  readonly peerId: string;
  readonly peerName?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly senderCard?: string;
  readonly senderRole?: 'owner' | 'admin' | 'member';
  readonly time: number;
  readonly segments: readonly Segment[];
  readonly format: 'array' | 'string';
}

/** The exact payload `get_msg` returns, whether from the window or the runtime. */
export function shapeMessage(input: MessageShape, context?: { media?: MediaAccess; messageIds: MessageIdRegistry }): Record<string, unknown> {
  const segments = prepareMessageSegments(input, context);
  return {
    // NapCat 的 get_msg 返回的是完整 message 事件形状，框架会直接把它当事件消费，
    // 只给 8 个字段会让读 post_type/self_id/sub_type 的插件拿不到值。
    post_type: 'message',
    self_id: input.selfId,
    ...messageIdentityFields({ messageId: input.ob11Id, nativeSeq: input.nativeSeq }),
    message_type: input.scene,
    sub_type: input.scene === 'group' ? 'normal' : 'friend',
    ...(input.scene === 'group'
      ? { group_id: Number(input.peerId) || 0, user_id: Number(input.senderId) || 0,
        ...(input.peerName ? { group_name: input.peerName } : {}) }
      : { user_id: Number(input.peerId) || 0 }),
    sender: {
      user_id: Number(input.senderId) || 0,
      nickname: input.senderName ?? '',
      ...(input.senderCard ? { card: input.senderCard } : {}),
      ...(input.senderRole ? { role: input.senderRole } : {}),
    },
    time: messageTimestamp(input.time, Math.floor(Date.now() / 1000)),
    font: 14,
    // 与 message 的实际序列化格式保持一致。
    message_format: input.format,
    message: formatMessage(segments, input.format),
    raw_message: toCqString(segments),
  };
}

