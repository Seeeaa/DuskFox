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
