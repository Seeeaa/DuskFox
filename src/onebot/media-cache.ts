import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { MediaPayload } from '../driver/types.ts';

export interface CachedMedia {
  readonly path: string; readonly name: string; readonly size: number; readonly etag: string;
  readonly createdAt: number; touchedAt: number; users: number;
}
/** Disposable files belonging only to this Fox instance; never QQ source paths. */
export class MediaFileCache {
  readonly #root: string;
  readonly #entries = new Map<string, CachedMedia>();
  readonly #pending = new Map<string, { promise: Promise<CachedMedia>; users: number }>();
  readonly #ready: Promise<void>;
  #generation = 0;
  constructor(root?: string, readonly maxBytes = Number(process.env.DUSKFOX_MEDIA_CACHE_BYTES || 256 * 1024 * 1024), readonly ttlMs = Number(process.env.DUSKFOX_MEDIA_CACHE_TTL_MS || 15 * 60_000)) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error('媒体缓存容量和 TTL 必须为正整数');
    this.#root = root || path.join(tmpdir(), 'duskfox-media-' + process.pid + '-' + randomBytes(6).toString('hex'));
    this.#ready = this.#initialize();
    this.#ready.catch(() => {});
  }
  async #initialize(): Promise<void> {
    await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
    for (const name of await fs.readdir(this.#root)) {
      if (/^df-media-[a-f0-9]{64}-[a-f0-9]{12}\.bin$/.test(name)) await fs.unlink(path.join(this.#root, name));
    }
  }
  clear(): void {
    this.#generation++;
    this.#pending.clear();
    for (const entry of this.#entries.values()) if (!entry.users) void fs.unlink(entry.path).catch(() => {});
    this.#entries.clear();
  }
  async acquire(key: string, load: () => Promise<MediaPayload>): Promise<{ media: CachedMedia; release(): void }> {
    await this.#ready;
    const generation = this.#generation;
    let pending = this.#pending.get(key);
    let entry = this.#entries.get(key);
    if (entry && Date.now() - entry.createdAt >= this.ttlMs) {
      this.#entries.delete(key);
      if (!entry.users) await fs.unlink(entry.path).catch(() => {});
      entry = undefined;
    }
    if (!entry) {
      if (!pending) {
        const reservation = { users: 0, promise: null as unknown as Promise<CachedMedia> };
        reservation.promise = (async () => {
          const payload = await load();
          const bytes = Buffer.from(payload.base64, 'base64');
          if (!bytes.length || payload.size > 0 && payload.size !== bytes.length) throw new Error('MEDIA_CONTENT_INCOMPLETE');
          const digest = createHash('sha256').update(bytes).digest('hex');
          const name = 'df-media-' + createHash('sha256').update(key).digest('hex') + '-' + randomBytes(6).toString('hex') + '.bin';
          const file = path.join(this.#root, name);
          await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
          if (generation !== this.#generation) { await fs.unlink(file); throw new Error('BRIDGE_ACCOUNT_SWITCHED'); }
          const created: CachedMedia = { path: file, name: payload.name, size: bytes.length,
            etag: '"' + digest + '"', createdAt: Date.now(), touchedAt: Date.now(), users: reservation.users };
          this.#entries.set(key, created);
          return created;
        })();
        pending = reservation;
        this.#pending.set(key, reservation);
      }
      pending.users++;
      try { entry = await pending.promise; }
      finally { if (this.#pending.get(key) === pending) this.#pending.delete(key); }
    }
    else entry.users++;
    if (generation !== this.#generation) {
      entry.users--;
      if (!entry.users) await fs.unlink(entry.path).catch(() => {});
      throw new Error('BRIDGE_ACCOUNT_SWITCHED');
    }
    entry.touchedAt = Date.now();
    const selected = entry;
    let released = false;
    return { media: selected, release: () => {
      if (released) return;
      released = true;
      selected.users--;
      if (this.#entries.get(key) !== selected && !selected.users) void fs.unlink(selected.path).catch(() => {});
      void this.#prune().catch(() => {});
    } };
  }
  async #prune(): Promise<void> {
    let bytes = [...this.#entries.values()].reduce((total, entry) => total + entry.size, 0);
    for (const [key, entry] of [...this.#entries].sort((a, b) => a[1].touchedAt - b[1].touchedAt)) {
      if (entry.users || Date.now() - entry.createdAt < this.ttlMs && bytes <= this.maxBytes) continue;
      // Remove the index before I/O so a new acquire cannot lease a deleted file.
      if (this.#entries.get(key) !== entry) continue;
      this.#entries.delete(key);
      bytes -= entry.size;
      await fs.unlink(entry.path).catch(() => {});
    }
  }
}
