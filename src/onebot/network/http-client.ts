import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AnyConnection, HttpClientConnection } from '../../core/config.ts';
import type { Ob11EventBase } from '../types.ts';
import { NetworkAdapter, type ConnectionInfo, type ConnectionStatus } from './base.ts';

const MAX_QUEUE = 500;
interface PendingEvent { readonly account: string; readonly selfId: number; readonly body: string; }

/** One ordered, bounded report queue per HTTP connection. */
export class HttpClientAdapter extends NetworkAdapter {
  #queue: PendingEvent[] = [];
  #task: Promise<void> | null = null;
  #abort: AbortController | null = null;
  #running = false;
  #epoch = 0;
  #status: ConnectionStatus = 'stopped';
  #detail = '未启动';
  #sent = 0;
  #failed = 0;
  #dropped = 0;
  #lastError = '';

  constructor(config: HttpClientConnection, host: ConstructorParameters<typeof NetworkAdapter>[2]) {
    super('http-client', config, host);
  }
  protected override runtimeFingerprint(config: AnyConnection): string {
    const typed = config as HttpClientConnection;
    return JSON.stringify([typed.url, typed.token, typed.timeout, typed.retries]);
  }
  async start(): Promise<void> {
    if (this.#running) return;
    const config = this.config as HttpClientConnection;
    if (!config.url) { this.#status = 'error'; this.#detail = '未配置上报地址'; return; }
    this.#epoch++;
    this.#running = true;
    this.#status = 'connected';
    this.#detail = '事件上报已启用';
    this.host.logger.info('net:http-client', `${config.name} 事件上报已启用`);
  }
  async stop(): Promise<void> {
    this.#running = false;
    this.#epoch++;
    this.#dropped += this.#queue.length;
    this.#queue = [];
    this.#abort?.abort();
    await this.#task;
    this.#status = 'stopped';
    this.#detail = '已停止';
  }
  publish(event: Ob11EventBase): void {
    if (!this.#running) return;
    this.#queue.push({ account: this.host.account(), selfId: event.self_id, body: JSON.stringify(event) });
    if (this.#queue.length > MAX_QUEUE) {
      this.#queue.shift();
      this.#dropped++;
      if (this.#dropped === 1 || this.#dropped % 100 === 0)
        this.host.logger.warn('net:http-client', `HTTP_EVENT_QUEUE_OVERFLOW: dropped=${this.#dropped}`);
    }
    this.#ensureDrain();
  }
  info(): ConnectionInfo {
    return { ...this.describe(this.#status,
      `${this.#detail} · 已发 ${this.#sent} · 失败 ${this.#failed} · 丢弃 ${this.#dropped}`, 0),
      delivery: { queued: this.#queue.length, sent: this.#sent, failed: this.#failed,
        dropped: this.#dropped, inFlight: this.#task !== null } };
  }
  #ensureDrain(): void {
    if (this.#task || !this.#running || !this.#queue.length) return;
    const epoch = this.#epoch;
    const controller = new AbortController();
    this.#abort = controller;
    const config = { ...this.config } as HttpClientConnection;
    this.#task = this.#drain(epoch, config, controller.signal).finally(() => {
      this.#task = null;
      if (this.#abort === controller) this.#abort = null;
      this.#ensureDrain();
    });
  }
  async #drain(epoch: number, config: HttpClientConnection, signal: AbortSignal): Promise<void> {
    const active = (event: PendingEvent) => this.#running && epoch === this.#epoch &&
      !signal.aborted && event.account === this.host.account();
    while (this.#running && epoch === this.#epoch && this.#queue.length) {
      const event = this.#queue.shift()!;
      if (!active(event)) { this.#dropped++; continue; }
      let delivered = false;
      for (let attempt = 0; attempt <= config.retries && active(event); attempt++) {
        try {
          await this.#post(config, event, signal);
          delivered = true;
          if (active(event)) { this.#sent++; this.#status = 'connected'; this.#detail = '事件上报已启用'; this.#lastError = ''; }
          break;
        } catch (error) {
          if (!active(event)) break;
          this.#lastError = error instanceof Error ? error.message : String(error);
          if (attempt < config.retries) await delay(200 * (attempt + 1), undefined, { signal }).catch(() => {});
        }
      }
      if (!active(event)) { this.#dropped++; continue; }
      if (!delivered) {
        this.#failed++;
        this.#status = 'error';
        this.#detail = `上报失败：${this.#lastError}`;
        this.host.logger.warn('net:http-client', `HTTP_EVENT_REPORT_FAILED: ${config.name}: ${this.#lastError}`);
      }
    }
  }
  async #post(config: HttpClientConnection, event: PendingEvent, signal: AbortSignal): Promise<void> {
    if (signal.aborted || event.account !== this.host.account()) throw new Error('HTTP_EVENT_OWNER_CHANGED');
    const headers: Record<string, string> = {
      'content-type': 'application/json', 'X-Self-ID': String(event.selfId),
      'X-Client-Role': 'Universal', 'User-Agent': 'duskfox',
    };
    if (config.token) {
      headers.authorization = `Bearer ${config.token}`;
      headers['X-Signature'] = 'sha1=' + createHmac('sha1', config.token).update(event.body, 'utf8').digest('hex');
    }
    const response = await fetch(config.url, { method: 'POST', headers, body: event.body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeout)]) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    await response.body?.cancel();
  }
}
