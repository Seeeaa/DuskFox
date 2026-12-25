import { clockTime, type Logger } from '../core/logger.ts';
import type { ConfigStore } from '../core/config.ts';
import type { Stats } from '../core/stats.ts';
import type { AccountDriver } from '../driver/types.ts';
import type { InboundMessage } from '../core/model.ts';
import { MessageIdRegistry } from '../core/message-id.ts';
import { MessageStore } from '../core/message-store.ts';
import { MediaAccess } from './media.ts';
import { createActionRegistry } from './actions/index.ts';
import type { ActionRegistry } from './actions/registry.ts';
import { buildHeartbeatEvent, buildLifecycleEvent, buildMessageEvent, buildNoticeEvent, buildRequestEvent } from './events.ts';
import { NetworkManager } from './network/manager.ts';
import type { ConnectionInfo, NetworkHost } from './network/base.ts';
import { ActionError, RETCODE, failedResponse, okResponse, type Ob11EventBase, type Ob11Response, type TransportName } from './types.ts';

/** One line in the console event stream. */
export interface ConsoleEvent {
  readonly seq: number;
  readonly time: string;
  readonly ts: number;
  readonly type: string;
  readonly summary: string;
}

const EVENT_RING = 300;

export interface OneBotServiceOptions {
  readonly logger: Logger;
  readonly config: ConfigStore;
  readonly driver: AccountDriver;
  readonly stats: Stats;
  readonly version: string;
  /** 消息 id 窗口的持久化文件；留空则只保存在内存里，重启后无法反查。 */
  readonly stateFile?: string;
  readonly mediaCacheDir?: string;
}

/**
 * Bridges the account driver to OneBot v11.
 *
 * Direction 1: driver events are converted once, fanned out to every transport
 * and mirrored into the console's event ring.
 * Direction 2: bot action calls are validated and dispatched to the driver.
 */
export class OneBotService {
  readonly registry: ActionRegistry;
  readonly messageIds: MessageIdRegistry;
  /** Recent messages, backing `get_msg`. */
  readonly messages: MessageStore;
  readonly media: MediaAccess;
  readonly #logger: Logger;
  readonly #config: ConfigStore;
  readonly #driver: AccountDriver;
  readonly #stats: Stats;
  readonly #version: string;
  readonly #startedAt = Date.now();
  readonly #events: ConsoleEvent[] = [];
  readonly #listeners = new Set<(event: ConsoleEvent) => void>();
  #eventSeq = 0;
  #manager!: NetworkManager;
  #heartbeat: NodeJS.Timeout | null = null;
  #online = false;
  #selfId = 0;
  /** Last account that actually owned the caches; retained while offline. */
  #accountUin = '';
  #running = false;
  #outboundSync: Promise<Record<string, unknown>> | null = null;

  async syncOutbound(): Promise<Record<string, unknown>> {
    if (!this.#driver.configureOutbound) throw new Error('当前驱动不提供出站配置');
    if (!this.#outboundSync) {
      const push = async (): Promise<Record<string, unknown>> => {
        let result: Record<string, unknown>;
        let sent: string;
        do {
          const next = { ...this.#config.outbound };
          sent = JSON.stringify(next);
          result = await this.#driver.configureOutbound!(next);
        } while (sent !== JSON.stringify(this.#config.outbound));
        return result;
      };
      this.#outboundSync = push().finally(() => { this.#outboundSync = null; });
    }
    return this.#outboundSync;
  }

  async outboundStatus(): Promise<Record<string, unknown>> {
    if (!this.#driver.outboundStatus) return { available: false, error: '当前驱动不提供出站配置' };
    try {
      const runtime = await this.#driver.outboundStatus();
      const overrides = (runtime.overrides || {}) as Record<string, unknown>;
      const expected = this.#config.outbound as Record<string, unknown>;
      const synced = Object.keys(overrides).length === Object.keys(expected).length &&
        Object.entries(expected).every(([key, value]) => overrides[key] === value);
      return { available: true, ...runtime, synced };
    }
    catch (error) { return { available: false, error: error instanceof Error ? error.message : String(error) }; }
  }

  constructor(options: OneBotServiceOptions) {
    this.#logger = options.logger;
    this.#config = options.config;
    this.#driver = options.driver;
    this.#stats = options.stats;
    this.#version = options.version;
    this.media = new MediaAccess(options.config, options.driver, options.logger, options.mediaCacheDir);
    this.registry = createActionRegistry(options.logger);
    // 两个窗口可以不同，但都从配置读取，逐出行为相同。
    this.messages = new MessageStore(options.config.onebot.messageStoreWindow);
    this.messageIds = new MessageIdRegistry(
      options.config.onebot.messageIdMode,
      options.config.onebot.messageIdWindow,
      options.stateFile ?? null,
    );
    this.#manager = this.#createManager();
  }

  get startedAt(): number {
    return this.#startedAt;
  }

  get selfId(): number {
    return this.#selfId;
  }

  get online(): boolean {
    return this.#online;
  }

  get driver(): AccountDriver {
    return this.#driver;
  }

  connections(): ConnectionInfo[] {
    return this.#manager?.connections() ?? [];
  }

  clientCount(): number {
    return this.#manager?.clientCount() ?? 0;
  }

  recentEvents(limit = 100): ConsoleEvent[] {
    const count = Math.max(1, Math.min(limit, EVENT_RING));
    return this.#events.slice(-count).reverse();
  }

  /** Subscribe to freshly published events (console live stream). */
  onEvent(listener: (event: ConsoleEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.messageIds.mode = this.#config.onebot.messageIdMode;
    this.#logger.info('onebot', `动作表已注册 ${this.registry.size} 个 API`);
    await this.#manager.start();
    try {
      await this.#driver.start();
      if (this.#driver.configureOutbound) {
        try { await this.syncOutbound(); }
        catch (error) { this.#logger.failure('onebot', '出站配置推送失败（下次桥接重连时重推）', error); }
      }
    } catch (error) {
      this.#logger.failure('onebot', '驱动启动失败', error);
    }
    this.publish(buildLifecycleEvent('enable', this.#eventContext(), { online: this.#online, good: this.#online }));
    this.#scheduleHeartbeat();
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    this.publish(buildLifecycleEvent('disable', this.#eventContext(), { online: this.#online, good: this.#online }));
    await this.#manager.stop();
    try {
      await this.#driver.stop();
    } catch (error) {
      this.#logger.failure('onebot', '驱动停止失败', error);
    }
  }

  /** Soft restart: transports and driver are rebuilt without exiting the process. */
  async restart(): Promise<void> {
    this.#logger.warn('onebot', '正在重启 OneBot 服务');
    await this.stop();
    this.#manager = this.#createManager();
    await this.start();
  }

  /** Apply a config change (network hot reload, message id mode, heartbeat). */
  async applyConfig(change: { section: string; changedConnections: string[]; fullReload: boolean }): Promise<void> {
    if (change.section === 'outbound') { await this.syncOutbound(); return; }
    if (change.section === 'network') {
      await this.#manager.apply(change as never);
      return;
    }
    if (change.section === 'onebot') {
      this.messageIds.mode = this.#config.onebot.messageIdMode;
      this.messageIds.setCapacity(this.#config.onebot.messageIdWindow);
      this.messages.setCapacity(this.#config.onebot.messageStoreWindow);
      this.#scheduleHeartbeat();
    }
  }

  /** Convert and fan out one driver message. */
  handleMessage(message: InboundMessage): void {
    const config = this.#config.onebot;
    if (message.self && !config.reportSelfMessage) return;
    if (message.scene === 'private' && !config.events.privateMessage) return;
    if (message.scene === 'group' && !config.events.groupMessage) return;
    if (!message.self) this.#stats.incMessagesIn();
    // 每条消息都留一行可读日志：谁、在哪个会话、哪些段、正文摘要。排查“没收到/发不出去”靠它。
    // 自己发的消息在 send_* 动作里已经记过一行，这里不重复占用 INFO。
    if (message.self) this.#logger.debug('onebot', describeMessage(message));
    else this.#logger.info('onebot', describeMessage(message));
    const event = buildMessageEvent(message, this.#eventContext());
    this.messages.save({
      account: String(this.#accountUin || this.#selfId || ''),
      nativeId: message.messageId,
      nativeSeq: message.seq,
      ob11Id: Number(event.message_id) || 0,
      scene: message.scene,
      peerId: message.peer.id,
      ...(message.peer.name ? { peerName: message.peer.name } : {}),
      senderId: message.sender.id,
      ...(message.sender.name ? { senderName: message.sender.name } : {}),
      ...(message.sender.card ? { senderCard: message.sender.card } : {}),
      ...(message.sender.role ? { senderRole: message.sender.role } : {}),
      time: message.time,
      self: message.self,
      segments: message.segments,
    });
    this.publish(event);
  }

  /** Called by drivers when they publish a notice/request. */
  handleNotice(notice: Parameters<typeof buildNoticeEvent>[0]): void {
    if (!this.#config.onebot.events.notice) return;
    const event = buildNoticeEvent(notice, this.#eventContext());
    if (event) this.publish(event);
  }

  handleRequest(request: Parameters<typeof buildRequestEvent>[0]): void {
    if (!this.#config.onebot.events.request) return;
    this.publish(buildRequestEvent(request, this.#eventContext()));
  }

  /** Publish a prepared event to every transport and the console ring. */
  publish(event: Ob11EventBase): void {
    this.#stats.incEvent();
    try {
      this.#manager.publish(event);
    } catch (error) {
      this.#logger.failure('onebot', '事件分发失败', error);
    }
    this.#remember(event);
  }

  /** Entry point used by every transport. */
  async dispatch(
    action: string,
    params: Record<string, unknown>,
    echo: unknown,
    transport: TransportName,
  ): Promise<Ob11Response> {
    try {
      this.#stats.incApiCall();
      const data = await this.registry.invoke(action, params, this.#actionContext());
      // 消息类动作默认记一行 INFO；DF_LOG_MESSAGES=0 可关闭。
      if (process.env.DF_LOG_MESSAGES !== '0' && /^send_/.test(action)) {
        const sent = data as { message_id?: number | string } | null;
        this.#logger.info(
          'onebot',
          `[发送] ${describeSend(action, params)}${sent && sent.message_id ? ' · id=' + sent.message_id : ''}`,
        );
      }
      return okResponse(data, echo);
    } catch (error) {
      this.#stats.incApiCall(true);
      const message = error instanceof Error ? error.message : String(error);
      const retcode = error instanceof ActionError ? error.retcode : RETCODE.server;
      // 能力缺失/查不到这类“框架在轮询但本来就没有”的错误不刷 warn，
      // 否则日志里全是同一行，真正的收发记录反而被埋掉。
      if (retcode === RETCODE.unsupported || retcode === RETCODE.notFound) {
        this.#logger.debug('onebot', `[${transport}] ${action} 跳过：${message}`);
      } else {
        this.#logger.warn('onebot', `[${transport}] ${action} 失败：${message}`);
      }
      return failedResponse(error, echo);
    }
  }

  /** Update cached account state after the driver reports it. */
  updateAccount(status: { online: boolean; uin: string }): void {
    const nextOnline = status.online;
    const nextUin = String(status.uin || '');
    const nextId = Number(nextUin) || 0;
    const changed = nextOnline !== this.#online;
    // 只有“真实换号”才清缓存：短暂离线（uin 为空）和同号重绑都保留引用/媒体。
    if (nextUin && nextUin !== this.#accountUin) {
      const switching = Boolean(this.#accountUin);
      this.#accountUin = nextUin;
      this.messageIds.setAccount(nextUin);
      this.messages.setAccount(nextUin);
      this.media.setAccount(nextUin);
      if (switching) this.#logger.info('onebot', `账号切换为 ${nextUin}：旧账号的消息/媒体映射已隔离`);
    }
    this.#online = nextOnline;
    this.#selfId = nextId;
    if (changed) {
      this.#logger.info('onebot', nextOnline ? `账号 ${status.uin} 上线` : '账号离线');
      if (this.#running && this.#config.onebot.events.metaEvent) {
        this.publish(buildLifecycleEvent(nextOnline ? 'enable' : 'disable', this.#eventContext(), {
          online: nextOnline,
          good: nextOnline,
        }));
      }
    }
  }

  #createManager(): NetworkManager {
    const host: NetworkHost = {
      logger: this.#logger,
      config: () => this.#config.onebot,
      selfId: () => this.#selfId,
      account: () => this.#accountUin,
      online: () => this.#online,
      dispatch: (action, params, echo, transport) => this.dispatch(action, params, echo, transport),
      lifecycle: (subtype) =>
        buildLifecycleEvent(subtype, this.#eventContext(), { online: this.#online, good: this.#online }),
    };
    return new NetworkManager(host, this.#logger, () => this.#config.network);
  }

  #scheduleHeartbeat(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    const interval = this.#config.onebot.heartbeatIntervalMs;
    this.#heartbeat = setInterval(() => {
      if (!this.#config.onebot.events.metaEvent) return;
      this.publish(buildHeartbeatEvent(this.#eventContext(), { online: this.#online, good: this.#online }, interval));
    }, interval);
    this.#heartbeat.unref?.();
  }

  #eventContext() {
    return {
      selfId: () => this.#selfId,
      config: () => this.#config.onebot,
      messageIds: this.messageIds,
      media: this.media,
    };
  }

  #actionContext() {
    return {
      driver: this.#driver,
      config: this.#config.onebot,
      logger: this.#logger,
      messageIds: this.messageIds,
      messages: this.messages,
      media: this.media,
      stats: this.#stats,
      selfId: () => this.#selfId,
      account: () => this.#accountUin,
      online: () => this.#online,
      status: () => this.#driver.status(),
      startedAt: this.#startedAt,
      version: this.#version,
      call: async (name: string, params: Record<string, unknown>) =>
        this.registry.invoke(name, params, this.#actionContext()),
    };
  }

  #remember(event: Ob11EventBase): void {
    this.#eventSeq += 1;
    const { type, summary } = summarise(event);
    const now = new Date();
    const record: ConsoleEvent = {
      seq: this.#eventSeq,
      time: clockTime(now),
      ts: now.getTime(),
      type,
      summary,
    };
    this.#events.push(record);
    if (this.#events.length > EVENT_RING) this.#events.splice(0, this.#events.length - EVENT_RING);
    for (const listener of this.#listeners) {
      try {
        listener(record);
      } catch {
        // A console stream must never break event delivery.
      }
    }
  }
}

/** Short, credential-free description of an event for the console list. */
export function summarise(event: Ob11EventBase): { type: string; summary: string } {
  const post = String(event.post_type);
  if (post === 'message' || post === 'message_sent') {
    const messageType = String(event.message_type ?? 'private');
    const id = messageType === 'group' ? event.group_id : event.user_id;
    const sender = (event.sender ?? {}) as { nickname?: string; user_id?: number };
    const text = previewText(event.message);
    return {
      type: post === 'message_sent' ? `message_sent.${messageType}` : `message.${messageType}`,
      summary: `${sender.nickname || id} → ${text}`,
    };
  }
  if (post === 'meta_event') {
    const kind = String(event.meta_event_type);
    if (kind === 'heartbeat') {
      const status = (event.status ?? {}) as { online?: boolean };
      return { type: 'meta_event.heartbeat', summary: `interval=${event.interval} online=${status.online}` };
    }
    return { type: `meta_event.${kind}`, summary: `sub_type=${event.sub_type}` };
  }
  if (post === 'notice') {
    return {
      type: `notice.${event.notice_type}`,
      summary: [event.group_id, event.user_id, event.operator_id].filter((value) => value !== undefined).join(' · '),
    };
  }
  if (post === 'request') {
    return { type: `request.${event.request_type}`, summary: String(event.comment ?? '') || `flag=${event.flag}` };
  }
  return { type: post, summary: '' };
}

/** 收/发消息的一行摘要：方向、会话、对方、段类型、正文预览。 */
function describeMessage(message: InboundMessage): string {
  const scene = message.scene === 'group' ? '[群聊] ' + message.peer.id : '[私聊] ' + message.peer.id;
  const segs = message.segments.map((segment) => segment.type).join(',') || '空';
  const who = message.self ? '' : ` ← ${message.sender.name || message.sender.id}`;
  return `[${message.self ? '发送' : '接收'}] ${scene}${who} · ${segs} · ${previewText(message.segments)}`;
}

/** 主动发送动作的一行摘要。 */
function describeSend(action: string, params: Record<string, unknown>): string {
  const target = action.includes('group')
    ? '[群聊] ' + String(params.group_id ?? '?')
    : '[私聊] ' + String(params.user_id ?? '?');
  const message = params.message;
  const segs = Array.isArray(message)
    ? message.map((segment) => String((segment as { type?: string })?.type ?? '?')).join(',')
    : 'text';
  return `${target} · ${segs} · ${previewText(message)}`;
}

function previewText(message: unknown): string {
  const flatten = (value: unknown): string => {
    if (typeof value === 'string') return value.replace(/\[CQ:[^\]]+\]/g, '');
    if (!Array.isArray(value)) return '';
    return value
      .map((segment) => {
        if (!segment || typeof segment !== 'object') return '';
        // 内部模型是 { type, text }，OneBot 线上格式是 { type, data: { text } }：两种都要认。
        const item = segment as { type?: string; text?: unknown; data?: { text?: unknown } };
        if (item.type === 'text') return String(item.text ?? item.data?.text ?? '');
        if (item.type === 'face') return '[表情]';
        if (item.type === 'image') return '[图片]';
        if (item.type === 'at') return '@';
        if (item.type === 'record') return '[语音]';
        return `[${item.type ?? '?'}]`;
      })
      .join('');
  };
  const text = flatten(message).replace(/\s+/g, ' ').trim();
  return text.length > 48 ? `${text.slice(0, 48)}…` : text || '(空消息)';
}
