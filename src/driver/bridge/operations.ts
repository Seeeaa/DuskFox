import { SEND_BUDGET } from '../../core/model.ts';
import type { RuntimeState } from '../runtime-state.ts';
import { BridgeHttpError, type BridgeTransport } from './transport.ts';
import { DriverError, DRIVER_CODES } from '../errors.ts';
import type { Friend, Group, GroupMember, InboundMessage, OutboundMessage, ProcessInfo, StrangerInfo } from '../../core/model.ts';
import type { MediaPayload, SendResult } from '../types.ts';
import type { BridgeStatusPayload } from './contract.ts';
import { describeSendCompatibility } from './contract.ts';
import type { BridgeEvents } from './events.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Segment, SendRequestContext } from '../../core/model.ts';

/** Only called for outbound actions; receive/get_msg/forward expansion never materialise media. */
async function outboundSegments(segments: readonly Segment[], limit: number): Promise<Segment[]> {
  return Promise.all(segments.map(async segment => {
    const data = { ...segment.data };
    if ((segment.type === 'forward' || segment.type === 'node') && Array.isArray(data.content)) {
      data.content = await outboundSegments(data.content as Segment[], limit);
    }
    if (['image', 'record', 'file', 'video'].includes(segment.type)) {
      const value = String(data.file || data.path || data.url || '');
      if (value && !/^(https?:|base64:|data:|dfm:)/i.test(value)) {
        const local = value.startsWith('file:') ? fileURLToPath(value) : value;
        let found = false;
        try {
          const stat = await fs.stat(local);
          found = stat.isFile();
          if (found && stat.size > limit) {
            throw new Error('FILE_TOO_LARGE: path=' + path.basename(local) + ' size=' + stat.size + ' limit=' + limit);
          }
        }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (found) {
          if (!data.name && !data.file_name) data.name = local.split(/[\\/]/).pop();
          data.file = 'base64://' + (await fs.readFile(local)).toString('base64');
        }
      }
    }
    return { ...segment, data };
  }));
}
export class BridgeOperations {
  #fileMaxBytes = 50 * 1024 * 1024;
  setFileMaxBytes(value: unknown): void {
    const limit = Number(value ?? (process.env.QQ_BRIDGE_FILE_MAX_BYTES || 50 * 1024 * 1024));
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('fileMaxBytes 必须是正整数');
    this.#fileMaxBytes = limit;
  }
  readonly #sendTails = new Map<string, Promise<void>>();
  readonly state: RuntimeState;
  readonly transport: BridgeTransport;
  readonly events: BridgeEvents;
  constructor(state: RuntimeState, transport: BridgeTransport, events: BridgeEvents) {
    this.setFileMaxBytes(undefined);
    this.state = state;
    this.transport = transport;
    this.events = events;
  }
  createSendContext(deadline: number): SendRequestContext {
    return { deadline: Math.min(deadline, Date.now() + SEND_BUDGET.requestMs),
      account: this.state.accountOwner || this.state.status.uin,
      generation: this.state.accountGeneration, nativeGeneration: this.state.nativeAccountGeneration, instance: this.state.instance,
      handedOff: false, cancelled: false };
  }

  #assertSend(request: SendRequestContext, confirmed = false): void {
    const uncertain = request.handedOff;
    if (!confirmed && (request.cancelled || Date.now() >= request.deadline)) {
      throw new DriverError(uncertain ? DRIVER_CODES.SEND_RESULT_UNKNOWN : DRIVER_CODES.SEND_NOT_SUBMITTED,
        uncertain ? '发送请求已过期，无法确认提交结果；请勿自动重试' : '发送请求已过期，消息未提交',
        { retryable: !uncertain });
    }
    if (!request.account || request.account !== this.state.accountOwner ||
        (request.generation !== undefined && request.generation !== this.state.accountGeneration) ||
        (request.instance && request.instance !== this.state.instance)) {
      throw new DriverError(confirmed ? DRIVER_CODES.ACCOUNT_SWITCHED : uncertain ? DRIVER_CODES.SEND_RESULT_UNKNOWN : DRIVER_CODES.ACCOUNT_SWITCHED,
        confirmed ? '原账号已确认发送，但账号或运行时已变化，不能登记到当前账号'
          : uncertain ? '提交后账号或运行时已变化，发送结果未知' : '请求所属账号或运行时已变化，消息未提交',
        { details: { submission: confirmed ? 'confirmed' : uncertain ? 'unknown' : 'not_submitted' } });
    }
    const compatibility = describeSendCompatibility(this.state.caps);
    if (!confirmed && compatibility.state !== 'compatible') {
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, compatibility.reason, { details: { submission: 'not_submitted' } });
    }
    if (!confirmed && !this.state.status.online) {
      throw new DriverError(uncertain ? DRIVER_CODES.SEND_RESULT_UNKNOWN : DRIVER_CODES.MESSAGE_SERVICE_UNAVAILABLE,
        uncertain ? '提交后消息服务不可达，发送结果未知' : '消息服务尚未就绪，消息未提交');
    }
  }

  async sendMessage(message: OutboundMessage): Promise<SendResult> {
    const request = message.request ?? this.createSendContext(Date.now() + SEND_BUDGET.requestMs);
    this.#assertSend(request);
    const key = request.account + ':' + request.generation + ':' + message.scene + ':' + message.peerId;
    const previous = this.#sendTails.get(key) || Promise.resolve();
    let timer: NodeJS.Timeout;
    const job = previous.catch(() => {}).then(() => {
      clearTimeout(timer);
      this.#assertSend(request);
      return this.#sendNow(message, request);
    });
    // Expiry rejects the caller promptly; the original tail stays in place so
    // later requests cannot overtake the still-running previous request.
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        request.cancelled = true;
        reject(new DriverError(DRIVER_CODES.QUEUE_EXPIRED, 'Fox 出站排队已过期，消息未提交', { retryable: true }));
      }, Math.max(1, Math.min(SEND_BUDGET.queueMs, request.deadline - Date.now())));
      timer.unref?.();
    });
    const tail = job.then(() => {}, () => {});
    this.#sendTails.set(key, tail);
    void tail.finally(() => { if (this.#sendTails.get(key) === tail) this.#sendTails.delete(key); });
    return Promise.race([job, expired]).finally(() => clearTimeout(timer));
  }

  async #prepare(message: OutboundMessage, request: SendRequestContext): Promise<Segment[]> {
    this.#assertSend(request);
    let timer: NodeJS.Timeout;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        request.cancelled = true;
        reject(new DriverError(DRIVER_CODES.SEND_NOT_SUBMITTED, '本地素材处理超时，消息未提交', { retryable: true }));
      }, Math.max(1, Math.min(SEND_BUDGET.prepareMs, request.deadline - Date.now())));
      timer.unref?.();
    });
    try {
      const segments = await Promise.race([outboundSegments(message.segments, this.#fileMaxBytes), expired]);
      this.#assertSend(request);
      return segments;
    } finally { clearTimeout(timer!); }
  }

  async #sendNow(message: OutboundMessage, request: SendRequestContext): Promise<SendResult> {
    this.#assertSend(request);
    const text = message.segments.map(segment => segment.type === 'text' ? String(segment.data.text ?? '') : '').join('');
    const plain = message.segments.every(segment => segment.type === 'text');
    if (!text.trim() && plain) throw new DriverError(DRIVER_CODES.BAD_REQUEST, '消息内容为空');
    if (this.state.contract >= 2 || this.state.caps.groupMessage || !plain || message.scene === 'group') {
      try {
        const segments = await this.#prepare(message, request);
        const sent = await this.transport.request<{ message_id?: string | number; unknown?: boolean; error?: string }>(
          '/api/send', 'POST', { scene: message.scene, peer_id: message.peerId, segments,
            ...(message.replyTo ? { reply_to: message.replyTo } : {}) }, request);
        if (sent?.unknown || sent?.message_id === undefined) {
          throw new DriverError(DRIVER_CODES.SEND_RESULT_UNKNOWN,
            String(sent?.error || 'bridge 未提供可信发送回执，结果未知；请勿自动重试'));
        }
        this.#assertSend(request, true);
        return { messageId: String(sent.message_id) };
      } catch (error) {
        if (!(error instanceof BridgeHttpError) || error.statusCode !== 404 || message.scene !== 'private' || !plain) throw error;
        // Explicit rejection of the unavailable route is the only legacy fallback.
        request.handedOff = false;
      }
    }
    this.#assertSend(request);
    if (message.scene !== 'private' || !plain) throw new DriverError(DRIVER_CODES.UNSUPPORTED, '旧运行时只支持私聊文本发送');
    const sent = await this.transport.request<{ message_id?: string | number; unknown?: boolean; error?: string }>(
      '/api/send-private', 'POST', { user_id: Number(message.peerId), message: text }, request);
    if (sent?.unknown || sent?.message_id === undefined) throw new DriverError(DRIVER_CODES.SEND_RESULT_UNKNOWN,
      String(sent?.error || 'bridge 未提供可信发送回执，结果未知；请勿自动重试'));
    this.#assertSend(request, true);
    return { messageId: String(sent.message_id) };
  }
  async recall(messageId: string): Promise<void> {
    if (!this.state.caps.recall)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供撤回能力');
    await this.transport.request('/api/recall', 'POST', { message_id: messageId });
  }
  async friendList(): Promise<Friend[]> {
    if (!this.state.caps.friendList)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供好友列表接口');
    const payload = await this.transport.request<{
      items?: Array<Record<string, unknown>>;
    }>('/api/friends');
    return (payload?.items ?? []).map((item) => ({
      id: String(item.user_id ?? ''),
      name: String(item.nickname ?? item.user_id ?? ''),
      ...(item.remark ? { remark: String(item.remark) } : {}),
    }));
  }
  async groupList(): Promise<Group[]> {
    if (!this.state.caps.groupList)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供群列表接口');
    const payload = await this.transport.request<{
      items?: Array<Record<string, unknown>>;
    }>('/api/groups');
    return (payload?.items ?? []).map((item) => ({
      id: String(item.group_id ?? ''),
      name: String(item.group_name ?? item.group_id ?? ''),
      ...(item.member_count !== undefined ? { memberCount: Number(item.member_count) } : {}),
      ...(item.max_member_count !== undefined ? { maxMemberCount: Number(item.max_member_count) } : {}),
    }));
  }
  async strangerInfo(userId: string): Promise<StrangerInfo> {
    if (!this.state.caps.strangerInfo)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供陌生人信息接口');
    const payload = await this.transport.request<Record<string, unknown>>(`/api/stranger?user_id=${encodeURIComponent(userId)}`);
    return {
      id: String(payload.user_id ?? userId),
      name: String(payload.nickname ?? userId),
      sex: payload.sex === 'male' || payload.sex === 'female' ? payload.sex : 'unknown',
      ...(payload.age !== undefined ? { age: Number(payload.age) } : {}),
    };
  }
  async groupMemberInfo(groupId: string, userId: string): Promise<GroupMember> {
    if (!this.state.caps.groupMemberInfo)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供群成员接口');
    const payload = await this.transport.request<Record<string, unknown>>(`/api/group-member?group_id=${encodeURIComponent(groupId)}&user_id=${encodeURIComponent(userId)}`);
    return toMember(payload, groupId, userId);
  }
  async groupMemberList(groupId: string): Promise<GroupMember[]> {
    if (!this.state.caps.groupMemberList)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供群成员列表接口');
    const payload = await this.transport.request<{
      items?: Array<Record<string, unknown>>;
    }>(`/api/group-members?group_id=${encodeURIComponent(groupId)}`);
    return (payload?.items ?? []).map((item) => toMember(item, groupId, String(item.user_id ?? '')));
  }
  async handleRequest(input: {
    readonly flag: string;
    readonly approve: boolean;
    readonly type: 'friend' | 'group';
    readonly subType?: string;
  }): Promise<void> {
    if (!this.state.caps.requestHandle)
      throw new DriverError(DRIVER_CODES.UNSUPPORTED, '桥接驱动未提供请求处理能力');
    await this.transport.request('/api/request', 'POST', {
      flag: input.flag,
      approve: input.approve,
      type: input.type,
      ...(input.subType ? { sub_type: input.subType } : {}),
    });
  }
  async processInfo(): Promise<ProcessInfo> {
    const status = await this.transport.request<BridgeStatusPayload>('/api/status');
    return {
      running: Boolean(status?.message_ready),
      pid: status?.pid,
      cpu: status?.cpu,
      memoryMb: status?.memory_mb,
      version: status?.version,
      args: '由原生桥接服务管理',
    };
  }
  /**
     * Native lookup used by `get_msg` when the framework's recent window has
     * already evicted the message. Contract v1 runtimes cannot answer this
     * (their message ids are sequence numbers), so they return null.
     */
  async setReaction(input: { scene: 'private' | 'group'; peerId: string; nativeId: string; emojiId: string; set: boolean; emojiType?: string }, supplied?: SendRequestContext): Promise<void> {
    const request = supplied || this.createSendContext(Date.now() + SEND_BUDGET.requestMs);
    this.#assertSend(request);
    await this.transport.request('/api/send/reaction', 'POST', { scene: input.scene, peer_id: input.peerId,
      message_id: input.nativeId, emoji_id: input.emojiId, emoji_type: input.emojiType, set: input.set }, request);
    this.#assertSend(request, true);
  }
  async poke(scene: 'private' | 'group', peerId: string, userId: string, supplied?: SendRequestContext): Promise<void> {
    const request = supplied || this.createSendContext(Date.now() + SEND_BUDGET.requestMs);
    this.#assertSend(request);
    await this.transport.request('/api/send/poke', 'POST', { scene, peer_id: peerId, user_id: userId }, request);
    this.#assertSend(request, true);
  }
  async historyPage(query: import('../types.ts').HistoryQuery): Promise<import('../types.ts').HistoryPage> {
    if (!this.state.caps.history) throw new DriverError(DRIVER_CODES.UNSUPPORTED, '当前 bridge 不支持历史查询');
    const account = this.state.accountOwner;
    const generation = this.state.accountGeneration;
    const parameters = new URLSearchParams({ scene: query.scene, peer_id: query.peerId, limit: String(query.limit ?? 20) });
    if (query.cursor) parameters.set('cursor', query.cursor);
    if (query.direction) parameters.set('direction', query.direction);
    if (query.anchor) parameters.set('anchor', query.anchor);
    if (query.anchorSeq) parameters.set('anchor_seq', query.anchorSeq);
    if (query.includeAnchor) parameters.set('include_anchor', '1');
    const page = await this.transport.request<{ messages: Record<string, unknown>[]; anchor: string; has_more: boolean; next_cursor?: string | null }>(`/api/history?${parameters}`);
    if (account !== this.state.accountOwner || generation !== this.state.accountGeneration)
      throw new DriverError(DRIVER_CODES.ACCOUNT_SWITCHED, '历史查询期间账号已变化');
    const messages = page.messages.map(data => this.events.toMessage(data, true)).filter((item): item is InboundMessage => item !== null);
    return { messages, anchor: page.anchor, hasMore: page.has_more === true, nextCursor: page.next_cursor ?? null };
  }
  async fetchMessage(nativeId: string, peer?: { scene: 'private' | 'group'; peerId: string }): Promise<InboundMessage | null> {
    if (this.state.contract < 2)
      return null;
    if (!nativeId)
      return null;
    try {
      const hint = peer ? `&scene=${peer.scene}&peer_id=${encodeURIComponent(peer.peerId)}` : '';
      const data = await this.transport.request<Record<string, unknown>>(`/api/message?message_id=${encodeURIComponent(nativeId)}${hint}`);
      return this.events.toMessage({ ...data, post_type: String(data.post_type ?? 'message') }, true);
    }
    catch (error) {
      if (error instanceof BridgeHttpError && error.statusCode === 404)
        return null;
      throw error;
    }
  }
  /**
     * Retrieve bytes for one selected media element; retain native error details.
     */
  async fetchMedia(nativeId: string, kind: 'image' | 'record' | 'file' | 'video', selector = ''): Promise<MediaPayload | null> {
    if (this.state.contract < 2)
      return null;
    if (!nativeId)
      return null;
    try {
      const data = await this.transport.request<{
        base64?: string;
        name?: string;
        size?: number;
      }>(`/api/media?message_id=${encodeURIComponent(nativeId)}&kind=${kind}&selector=${encodeURIComponent(selector)}`);
      const base64 = String(data.base64 ?? '');
      if (!base64)
        throw new Error('桥接媒体响应缺少 base64：' + kind + ' msg=' + nativeId);
      return { base64, name: String(data.name ?? ''), size: Number(data.size ?? 0) };
    }
    catch (error) {
      // 409 = 消息在、字节还没落盘，可重试；用稳定 code 让动作层报 1405 而不是“消息不存在”。
      if (error instanceof BridgeHttpError && error.statusCode === 409) {
        throw new DriverError(DRIVER_CODES.MEDIA_NOT_READY, error.message, { statusCode: 409, cause: error });
      }
      if (error instanceof BridgeHttpError && error.statusCode === 404)
        return null;
      throw error;
    }
  }
  /**
     * 展开合并转发：运行时把节点归一化成 OneBot 段数组，这里再转成内部段。
     * 原生错误继续上抛，保留下载和展开失败的实际原因。
     */
  async fetchForward(nativeId: string): Promise<unknown[] | null> {
    if (this.state.contract < 2)
      return null;
    if (!nativeId)
      return null;
    try {
      const data = await this.transport.request<{
        content?: unknown[];
      }>(`/api/forward?message_id=${encodeURIComponent(nativeId)}`);
      if (!data || !Array.isArray(data.content))
        throw new Error('桥接转发响应缺少 content 节点数组');
      return data.content;
    }
    catch (error) {
      if (error instanceof BridgeHttpError && error.statusCode === 404)
        return null;
      throw error;
    }
  }
}
function toMember(payload: Record<string, unknown>, groupId: string, userId: string): GroupMember {
  const role = payload.role === 'owner' || payload.role === 'admin' ? payload.role : 'member';
  return {
    groupId: String(payload.group_id ?? groupId),
    userId: String(payload.user_id ?? userId),
    name: String(payload.nickname ?? payload.card ?? userId),
    ...(payload.card ? { card: String(payload.card) } : {}),
    role,
  };
}
