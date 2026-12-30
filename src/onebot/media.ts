import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { MediaFileCache } from './media-cache.ts';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import type { ConfigStore } from '../core/config.ts';
import type { Logger } from '../core/logger.ts';
import type { Segment } from '../core/model.ts';
import type { AccountDriver, MediaPayload } from '../driver/types.ts';
import { DriverError, DRIVER_CODES, driverErrorCode } from '../driver/errors.ts';

export type MediaKind = 'image' | 'record' | 'file' | 'video';
export interface MediaReference {
  nativeId: string;
  kind: MediaKind;
  selector: string;
  /** Owning QQ account; empty only for references created before login. */
  account: string;
}

const KINDS = new Set(['image', 'record', 'file', 'video']);

/** Bounded admission; queued requests do not start a bridge download. */
class Limiter {
  #active = 0;
  readonly #queue: Array<() => void> = [];
  constructor(readonly concurrency: number, readonly maxQueue: number) {}
  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#active >= this.concurrency) {
      if (this.#queue.length >= this.maxQueue) throw new Error('MEDIA_BUSY: 媒体队列已满');
      await new Promise<void>(resolve => this.#queue.push(resolve));
    } else this.#active++;
    try { return await operation(); }
    finally { const next = this.#queue.shift(); if (next) next(); else this.#active--; }
  }
}
const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  wav: 'audio/wav', mp3: 'audio/mpeg', amr: 'audio/amr', silk: 'audio/silk',
  ogg: 'audio/ogg', opus: 'audio/ogg', pdf: 'application/pdf', txt: 'text/plain',
};

/** A locator contains no container path and selects one element, not just one message. */
export function mediaReference(nativeId: string, kind: MediaKind, selector = '', account = ''): string {
  return 'dfm:' + Buffer.from(JSON.stringify([nativeId, kind, selector, String(account || '')])).toString('base64url');
}

export function parseMediaReference(value: string): MediaReference | null {
  if (!value.startsWith('dfm:')) return null;
  try {
    const encoded = value.slice(4);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) return null;
    const tuple: unknown = JSON.parse(bytes.toString('utf8'));
    // 3-tuple is the 1.2.6 format (no account); 4-tuple carries the owner.
    if (!Array.isArray(tuple) || (tuple.length !== 3 && tuple.length !== 4)) return null;
    const [nativeId, kind, selector, account = ''] = tuple as unknown[];
    if (typeof nativeId !== 'string' || !nativeId || typeof kind !== 'string' || !KINDS.has(kind) ||
        typeof selector !== 'string' || typeof account !== 'string') return null;
    return { nativeId, kind: kind as MediaKind, selector, account };
  } catch { return null; }
}

/** Reuse the console's HTTP listener for lazy downloads, including reverse-WS-only bots. */
export class MediaAccess {
  readonly #config: ConfigStore;
  readonly #driver: AccountDriver;
  readonly #logger: Logger;
  readonly #fallbackKey = randomBytes(32).toString('hex');
  readonly #pending = new Map<string, Promise<MediaPayload>>();
  readonly #downloads = new Limiter(2, 16);
  readonly #responses = new Limiter(4, 32);
  readonly #files: MediaFileCache;
  #boundHost = '';
  #boundPort = 0;
  #account = '';
  #generation = 0;

  constructor(config: ConfigStore, driver: AccountDriver, logger: Logger, cacheDir?: string) {
    this.#config = config;
    this.#driver = driver;
    this.#logger = logger;
    this.#files = new MediaFileCache(cacheDir);
  }

  bind(host: string, port: number): void {
    this.#boundHost = host;
    this.#boundPort = port;
  }

  /** A real account switch drops in-flight downloads from the old account. */
  setAccount(next: string): void {
    const account = String(next || '').trim();
    if (!account || account === this.#account) return;
    if (this.#account) { this.#pending.clear(); this.#files.clear(); this.#generation++; }
    this.#account = account;
  }

  #signature(payload: string): string {
    return createHmac('sha256', this.#config.webui.token || this.#fallbackKey).update(payload).digest('base64url');
  }

  #fromTicket(ticket: string): MediaReference | null {
    const dot = ticket.lastIndexOf('.');
    if (dot < 1) return null;
    const payload = ticket.slice(0, dot);
    const signature = Buffer.from(ticket.slice(dot + 1));
    const expected = Buffer.from(this.#signature(payload));
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
    return parseMediaReference('dfm:' + payload);
  }

  locate(value: string): MediaReference | null {
    const ref = parseMediaReference(value);
    if (ref) return ref;
    try {
      const match = new URL(value).pathname.match(/\/media\/([^/]+)\//);
      return match?.[1] ? this.#fromTicket(match[1]) : null;
    } catch { return null; }
  }

  url(reference: string, name = 'media'): string {
    const ref = parseMediaReference(reference);
    if (!ref) throw new Error('媒体标识无效：' + reference);
    const payload = reference.slice(4);
    let base = process.env.DUSKFOX_MEDIA_BASE_URL?.trim();
    if (!base) {
      let host = this.#boundHost || this.#config.webui.host;
      if (host === '0.0.0.0' || host === '::') host = hostname();
      if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
      base = 'http://' + host + ':' + (this.#boundPort || this.#config.webui.port);
    }
    return base.replace(/\/+$/, '') + '/media/' + payload + '.' + this.#signature(payload) + '/' + encodeURIComponent(name || 'media');
  }

  /** Same representation for live events, get_msg and get_forward_msg nodes. */
  decorate(nativeId: string, segments: readonly Segment[]): Segment[] {
    return segments.map(segment => {
      if (!KINDS.has(segment.type)) return segment;
      const data = { ...segment.data };
      const kind = segment.type as MediaKind;
      const existing = this.locate(String(data.file_id || '')) || this.locate(String(data.file || ''));
      const reference = existing
        ? mediaReference(existing.nativeId, existing.kind, existing.selector, existing.account || this.#account)
        : mediaReference(nativeId, kind, '', this.#account);
      let name = String(data.file_name || data.name || '').split(/[\\/]/).pop() || '';
      if (!name) {
        const file = String(data.file || '');
        name = file.split(/[\\/]/).pop() || kind;
        if (this.locate(file)) {
          try { name = decodeURIComponent(new URL(file).pathname.split('/').pop() || kind); }
          catch { /* Keep the existing basename for a non-URL locator. */ }
        }
      }
      const originalUrl = String(data.qq_url || data.url || '');
      if (/^https?:\/\//i.test(originalUrl) && !this.locate(originalUrl)) data.qq_url = originalUrl;
      const url = this.url(reference, name);
      delete data.path;
      return {
        ...segment,
        data: {
          ...data, file_id: reference, url,
          // AstrBot File uses url; Record/Video often read file directly.
          file: kind === 'file' ? name : url,
          ...(kind === 'file' ? { name, file_name: name } : {}),
        },
      };
    });
  }

  async read(ref: MediaReference): Promise<MediaPayload> {
    if (!this.#driver.fetchMedia) throw new Error('当前驱动不支持媒体下载');
    if (!ref.account || !this.#account || ref.account !== this.#account) {
      throw new DriverError(DRIVER_CODES.ACCOUNT_MISMATCH,
        '媒体引用属于另一个账号（' + ref.account + '），当前账号为 ' + this.#account);
    }
    const key = mediaReference(ref.nativeId, ref.kind, ref.selector, ref.account);
    const generation = this.#generation;
    const assertOwner = () => {
      if (ref.account !== this.#account || generation !== this.#generation) {
        throw new DriverError(DRIVER_CODES.ACCOUNT_SWITCHED, '媒体请求所属账号已变化');
      }
    };
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.#downloads.run(() => {
        assertOwner();
        return this.#driver.fetchMedia!(ref.nativeId, ref.kind, ref.selector);
      }).then(media => {
        assertOwner();
        if (!media) throw new Error('运行时未返回媒体内容：' + key);
        return media;
      });
      this.#pending.set(key, pending);
    }
    try { return await pending; }
    finally { if (this.#pending.get(key) === pending) this.#pending.delete(key); }
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    if (!(request.url || '').startsWith('/media/')) return false;
    try {
      return await this.#responses.run(async () => {
        if (response.destroyed) return true;
        const handled = await this.#handle(request, response);
        if (handled && !response.writableFinished && !response.destroyed) await finished(response, { cleanup: true });
        return handled;
      });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        const detail = error instanceof Error ? error.message : String(error);
        response.writeHead(detail.includes('MEDIA_BUSY') ? 429 : 502, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: detail }));
      }
      return true;
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url || '/', 'http://localhost');
    if (!url.pathname.startsWith('/media/')) return false;
    const fail = (status: number, error: string): void => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error }));
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      fail(405, '媒体接口只支持 GET/HEAD');
      return true;
    }
    const match = url.pathname.match(/^\/media\/([^/]+)\/[^/]+$/);
    const ref = match?.[1] ? this.#fromTicket(match[1]) : null;
    if (!ref) { fail(403, '媒体链接无效'); return true; }
    try {
      const generation = this.#generation;
      const lease = await this.#files.acquire(mediaReference(ref.nativeId, ref.kind, ref.selector, ref.account), () => this.read(ref));
      const media = lease.media;
      try {
        if (generation !== this.#generation || ref.account !== this.#account) throw new DriverError(DRIVER_CODES.ACCOUNT_SWITCHED, '媒体请求所属账号已变化');
        const handle = await fs.open(media.path, 'r');
        const magic = Buffer.alloc(12);
        try { await handle.read(magic, 0, 12, 0); } finally { await handle.close(); }
        const bytes = magic;
        const ext = media.name.split('.').pop()?.toLowerCase() || '';
        // Preserve the original filename, while describing actual image bytes correctly.
        const imageMime = bytes.subarray(0, 6).toString('ascii').match(/^GIF8[79]a$/) ? 'image/gif'
          : bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
          : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
          : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '';
        const headers: Record<string, string | number> = {
          'content-type': imageMime || MIME[ext] || 'application/octet-stream',
          'content-disposition': "inline; filename*=UTF-8''" + encodeURIComponent(media.name || ref.kind),
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
          etag: media.etag,
        };
        let start = 0;
        let end = media.size - 1;
        let status = 200;
        if (request.headers['if-none-match']?.split(',').map(value => value.trim()).includes(media.etag) && !request.headers.range) {
          response.writeHead(304, headers); response.end(); return true;
        }
        const useRange = request.headers.range && (!request.headers['if-range'] || request.headers['if-range'] === media.etag);
        if (useRange) {
          const range = request.headers.range!.match(/^bytes=(\d*)-(\d*)$/);
          if (!range || (!range[1] && !range[2])) { response.setHeader('content-range', 'bytes */' + media.size); fail(416, '无效的 Range'); return true; }
          if (!range[1]) start = Math.max(0, media.size - Number(range[2]));
          else {
            start = Number(range[1]);
            if (range[2]) end = Math.min(end, Number(range[2]));
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= media.size) {
            response.writeHead(416, { 'content-range': 'bytes */' + media.size });
            response.end();
            return true;
          }
          status = 206;
          headers['content-range'] = 'bytes ' + start + '-' + end + '/' + media.size;
        }
        headers['content-length'] = end - start + 1;
        response.writeHead(status, headers);
        if (request.method === 'HEAD') response.end();
        else await pipeline(createReadStream(media.path, { start, end }), response);
      } finally { lease.release(); }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#logger.warn('onebot:media', detail);
      if (!response.headersSent && !response.destroyed) fail(detail.includes('MEDIA_BUSY') ? 429 : ([DRIVER_CODES.ACCOUNT_MISMATCH, DRIVER_CODES.NOT_FOUND] as readonly string[]).includes(driverErrorCode(error)) ? 410 : driverErrorCode(error) === DRIVER_CODES.ACCOUNT_SWITCHED || detail.includes('MEDIA_NOT_READY') ? 409 : 502, detail);
    }
    return true;
  }
}
