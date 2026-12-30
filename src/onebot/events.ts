import type { AccountNotice, AccountRequest, InboundMessage } from '../core/model.ts';
import type { MessageIdRegistry } from '../core/message-id.ts';
import type { OnebotConfig } from '../core/config.ts';
import { formatMessage, toCqString } from './segments.ts';
import type { Ob11EventBase, Ob11Status } from './types.ts';
import type { MediaAccess } from './media.ts';
import { messageIdentityFields, prepareMessageSegments, messageTimestamp } from './message-fields.ts';

export interface EventContext {
  /** Numeric QQ id, 0 while the account is offline. */
  readonly selfId: () => number;
  readonly config: () => OnebotConfig;
  readonly messageIds: MessageIdRegistry;
  readonly media?: MediaAccess;
}

function base(
  ctx: EventContext,
  postType: Ob11EventBase['post_type'],
  extra: Record<string, unknown>,
  time = Math.floor(Date.now() / 1000),
): Ob11EventBase {
  return { time, self_id: ctx.selfId(), post_type: postType, ...extra };
}

/** 事件 time 用消息自身时间（秒），缺失或非法时才退回到当前时刻。 */
function messageTime(message: InboundMessage): number {
  const time = Number(message.time);
  return messageTimestamp(time, Math.floor(Date.now() / 1000));
}

/**
 * Build `message` or `message_sent` events from an inbound driver message.
 *
 * OneBot defines `message_sent` for messages this account sent itself; NapCat
 * uses the same split, so frameworks that toggle `report_self_message` get the
 * event type they expect instead of a normal `message` with a self sender.
 */
export function buildMessageEvent(message: InboundMessage, ctx: EventContext): Ob11EventBase {
  const config = ctx.config();
  const format = config.messagePostFormat;
  const numericId = ctx.messageIds.register(message.messageId, message.scene, message.peer.id);
  const sourceSender = (message.raw as { sender?: Record<string, unknown> } | undefined)?.sender;
  const sender = {
    ...sourceSender,
    user_id: Number(message.sender.id) || 0,
    nickname: message.sender.name ?? '',
    ...(message.sender.card ? { card: message.sender.card } : {}),
    ...(message.sender.role ? { role: message.sender.role } : {}),
  };
  // 引用段的 id 来自桥接的原生 msgId；对外必须换成 OneBot 侧的数字 id，
  // 否则机器人拿到的 reply id 和 message_id 对不上，回引会失败。
  const segments = prepareMessageSegments({ nativeId: message.messageId, scene: message.scene,
    peerId: message.peer.id, segments: message.segments }, ctx);
  const common = {
    ...(message.raw && typeof message.raw === 'object' ? message.raw : {}),
    self_id: ctx.selfId(),
    post_type: message.self ? 'message_sent' : 'message',
    time: messageTime(message),
    // 与 NapCat 对齐的字段：message_seq/real_id/real_seq/user_id 缺了不影响普通收发，
    // 但部分框架/插件会直接读它们，补上成本很低。
    ...messageIdentityFields({ messageId: numericId, nativeSeq: message.seq }),
    message: formatMessage(segments, format),
    raw_message: toCqString(segments),
    font: 14,
    // message 字段按 format 序列化，message_format 必须与之一致，否则框架按错格式解析。
    message_format: format,
    sender,
    ...(config.debug && message.raw !== undefined ? { raw: message.raw } : {}),
  };
  const postType = message.self ? 'message_sent' : 'message';
  const time = messageTime(message);
  if (message.scene === 'group') {
    return base(ctx, postType, {
      message_type: 'group',
      sub_type: 'normal',
      group_id: Number(message.peer.id) || 0,
      ...(message.peer.name ? { group_name: message.peer.name } : {}),
      // NapCat 的群消息事件也带顶层 user_id（发送者 QQ）。
      user_id: Number(message.sender.id) || 0,
      ...common,
    }, time);
  }
  return base(ctx, postType, {
    message_type: 'private',
    sub_type: 'friend',
    user_id: Number(message.peer.id) || 0,
    ...common,
  }, time);
}

/** Notice event, or a lifecycle meta event for session transitions. */
export function buildNoticeEvent(notice: AccountNotice, ctx: EventContext): Ob11EventBase | null {
  const identity = Object.fromEntries(['user_uid', 'operator_uid', 'target_uid', 'native_seq'].flatMap(key => {
    const value = notice.detail?.[key];
    return typeof value === 'string' && value ? [[key, value]] : [];
  }));
  const noticeEvent = (extra: Record<string, unknown>) => base(ctx, 'notice', { ...identity, ...extra }, messageTimestamp(notice.time, Math.floor(Date.now() / 1000)));
  const rawId = String(notice.detail?.message_id || '');
  const recalledId = rawId && rawId !== '0' ? ctx.messageIds.register(rawId, notice.scene, notice.peer.id) : 0;
  const groupId = Number(notice.peer.id) || 0;
  const userId = Number(notice.user.id) || 0;
  switch (notice.kind) {
    case 'reaction':
      return noticeEvent({ notice_type: notice.scene === 'group' ? 'group_msg_emoji_like' : 'friend_msg_emoji_like',
        ...(notice.scene === 'group' ? { group_id: groupId } : {}), user_id: userId,
        message_id: recalledId, message_seq: String(notice.detail?.native_seq || ''),
        likes: Array.isArray(notice.detail?.likes) ? notice.detail.likes : [], is_add: notice.detail?.is_add === true });
    case 'poke':
      return noticeEvent({ notice_type: 'notify', sub_type: 'poke', user_id: userId,
        target_id: Number(notice.detail?.target_id) || 0,
        ...(notice.scene === 'group' ? { group_id: groupId } : {}) });
    case 'friend_add':
      return noticeEvent({ notice_type: 'friend_add', user_id: userId });
    case 'group_card':
      return noticeEvent({ notice_type: 'group_card', group_id: groupId, user_id: userId,
        card_new: String(notice.detail?.card_new ?? ''), card_old: String(notice.detail?.card_old ?? '') });
    case 'friend_recall':
      return noticeEvent({
        notice_type: 'friend_recall',
        user_id: userId,
        message_id: recalledId,
      });
    case 'group_recall':
      return noticeEvent({
        notice_type: 'group_recall',
        group_id: groupId,
        user_id: userId,
        operator_id: Number(notice.detail?.operator_id ?? userId),
        message_id: recalledId,
      });
    case 'group_increase':
      return noticeEvent({
        notice_type: 'group_increase',
        sub_type: String(notice.detail?.sub_type ?? 'approve'),
        group_id: groupId,
        operator_id: Number(notice.detail?.operator_id ?? 0),
        user_id: userId,
      });
    case 'group_decrease':
      return noticeEvent({
        notice_type: 'group_decrease',
        sub_type: String(notice.detail?.sub_type ?? 'leave'),
        group_id: groupId,
        operator_id: Number(notice.detail?.operator_id ?? 0),
        user_id: userId,
      });
    case 'group_admin':
      return noticeEvent({
        notice_type: 'group_admin',
        sub_type: String(notice.detail?.sub_type ?? 'set'),
        group_id: groupId,
        user_id: userId,
      });
    case 'group_ban':
      return noticeEvent({
        notice_type: 'group_ban',
        sub_type: String(notice.detail?.sub_type ?? 'ban'),
        group_id: groupId,
        operator_id: Number(notice.detail?.operator_id ?? 0),
        user_id: userId,
        duration: Number(notice.detail?.duration ?? 0),
      });
    case 'group_upload':
      return noticeEvent({
        notice_type: 'group_upload',
        group_id: groupId,
        user_id: userId,
        file: {
          id: String(notice.detail?.file_id ?? ''),
          name: String(notice.detail?.file_name ?? ''),
          size: Number(notice.detail?.file_size ?? 0),
          busid: Number(notice.detail?.busid ?? 0),
        },
      });
    default:
      return null;
  }
}

/**
 * OneBot request events are keyed by numeric QQ ids. When the runtime only saw an
 * alphanumeric uid, `user_id` degrades to 0; the raw uid then rides along so a
 * bot can show the applicant instead of silently treating it as account 0.
 * The `flag` always carries the runtime's own handle, so approving still works.
 */
export function buildRequestEvent(request: AccountRequest, ctx: EventContext): Ob11EventBase {
  const requestEvent = (extra: Record<string, unknown>) => base(ctx, 'request', extra, messageTimestamp(request.time, Math.floor(Date.now() / 1000)));
  const userId = Number(request.user.id) || 0;
  const uid = request.user.uid ?? '';
  const identity = { user_id: userId, ...(userId === 0 && uid ? { uid } : {}) };
  if (request.kind === 'friend') {
    return requestEvent({
      request_type: 'friend',
      ...identity,
      comment: request.comment,
      flag: request.flag,
    });
  }
  return requestEvent({
    request_type: 'group',
    sub_type: String(request.detail?.sub_type ?? 'add'),
    group_id: Number(request.peer.id) || 0,
    ...identity,
    comment: request.comment,
    flag: request.flag,
  });
}

export function buildLifecycleEvent(
  subtype: 'connect' | 'enable' | 'disable',
  ctx: EventContext,
  status: Ob11Status,
): Ob11EventBase {
  return base(ctx, 'meta_event', {
    meta_event_type: 'lifecycle',
    sub_type: subtype,
    status,
  });
}

export function buildHeartbeatEvent(ctx: EventContext, status: Ob11Status, interval: number): Ob11EventBase {
  return base(ctx, 'meta_event', {
    meta_event_type: 'heartbeat',
    status,
    interval,
  });
}
