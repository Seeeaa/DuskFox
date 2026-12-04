import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface Entry {
  readonly nativeId: string;
  readonly scene: 'private' | 'group';
  readonly peerId: string;
  /** QQ account that owned this native id; empty only for records created before login. */
  readonly account: string;
}

export interface ResolvedMessageId extends Entry {
  readonly numericId: number;
}

/** On-disk window; version 2 adds the account so another login cannot reuse it. */
interface PersistedState {
  readonly version: number;
  readonly account: string;
  readonly mode: 'hash' | 'seq';
  readonly seq: number;
  readonly entries: readonly {
    readonly numericId: number;
    readonly nativeId: string;
    readonly scene: 'private' | 'group';
    readonly peerId: string;
  }[];
}

const DEFAULT_CAPACITY = 5000;
const STATE_VERSION = 2;
/** Coalescing window for disk writes: a burst of messages costs one write. */
const PERSIST_DELAY_MS = 1000;
const KEY_SEPARATOR = '\u0000';

/**
 * Maps driver native message ids to the positive 32 bit ids OneBot clients see.
 *
 * Like napcat, no database is involved: a bounded table keeps roughly the last
 * {@link capacity} messages, which is all a bot needs for recall and lookups.
 * `hash` mode derives the id from a digest so the same message keeps the same
 * id across restarts; `seq` mode hands out a monotonic counter.
 *
 * Every entry also carries the owning account. A real account switch clears the
 * window (ids from one account must never resolve against another); the same
 * account reconnecting keeps it. Files written by 1.2.6 have no account and are
 * left untouched as `.legacy` instead of being assumed to belong to the next
 * login.
 */
export class MessageIdRegistry {
  #capacity: number;
  readonly #stateFile: string | null;
  #mode: 'hash' | 'seq';
  #seq = 0;
  #account = '';
  #legacyFile = false;
  /** numeric id -> entry, insertion ordered for LRU trimming. */
  readonly #byId = new Map<number, Entry>();
  /** `account|scene|peerId|nativeId` -> numeric id. */
  readonly #byNative = new Map<string, number>();
  #persistTimer: NodeJS.Timeout | null = null;
  #dirty = false;
  #lastPersistError = '';
  readonly #onExit: (() => void) | null;

  constructor(mode: 'hash' | 'seq' = 'hash', capacity = DEFAULT_CAPACITY, stateFile: string | null = null) {
    this.#mode = mode;
    this.#capacity = capacity;
    this.#stateFile = stateFile;
    if (stateFile) this.#restore(stateFile);
    this.#onExit = stateFile ? () => this.flush() : null;
    // A synchronous last write on exit is the only durable hook left after
    // the debounce timer was dropped by the event loop shutting down.
    if (this.#onExit) process.once('exit', this.#onExit);
  }

  get mode(): 'hash' | 'seq' {
    return this.#mode;
  }

  set mode(next: 'hash' | 'seq') {
    if (next === this.#mode) return;
    this.#mode = next;
    // Ids from the previous scheme are no longer derivable: drop them rather
    // than hand out numbers that can never be resolved again.
    this.#byId.clear();
    this.#byNative.clear();
    this.#schedulePersist();
  }

  get size(): number {
    return this.#byId.size;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get account(): string {
    return this.#account;
  }

  /** Resize the window without changing its account. */
  setCapacity(next: number): void {
    if (!Number.isSafeInteger(next) || next < 1) throw new Error('消息保留窗口必须是正整数');
    if (next === this.#capacity) return;
    this.#capacity = next;
    this.#trim();
    this.#schedulePersist();
  }

  /**
   * Bind the window to the account that just became active.
   *
   * A different account drops every old mapping; adopting a restored file with
   * the same account keeps the window. An unowned (v1) file is never adopted.
   */
  setAccount(next: string): void {
    const account = String(next || '').trim();
    if (!account) return;
    if (account === this.#account) return;
    const previous = this.#account;
    const mismatched = [...this.#byId.values()].some((entry) => entry.account !== account);
    if ((previous && previous !== account) || mismatched) {
      this.#byId.clear();
      this.#byNative.clear();
    }
    this.#account = account;
    // Persist even when adopting: the file must carry the account from now on.
    this.#schedulePersist();
  }

  /** Register a native message and return the numeric id clients will see. */
  register(nativeId: string, scene: 'private' | 'group', peerId: string): number {
    const entry: Entry = { nativeId, scene, peerId, account: this.#account };
    const key = this.#key(entry);
    const existing = this.#byNative.get(key);
    if (existing !== undefined && this.#byId.has(existing)) return existing;

    const numericId = this.#mode === 'seq' ? ++this.#seq : this.#hashId(key);
    if (!Number.isSafeInteger(numericId) || numericId < 1 || numericId > 0x7fffffff || this.#byId.has(numericId)) {
      throw new Error('MESSAGE_ID_EXHAUSTED: 无法分配不重复的 int31 消息 ID');
    }
    this.#byId.set(numericId, entry);
    this.#byNative.set(key, numericId);
    this.#trim();
    this.#schedulePersist();
    return numericId;
  }

  /** Resolve a numeric id back to its driver native id. */
  resolve(numericId: number): ResolvedMessageId | null {
    const entry = this.#byId.get(numericId);
    if (!entry) return null;
    if (this.#account && entry.account && entry.account !== this.#account) return null;
    return { ...entry, numericId };
  }

  /** Native id for a numeric id, or null when it fell out of the window. */
  nativeIdOf(numericId: number): string | null {
    return this.resolve(numericId)?.nativeId ?? null;
  }

  clear(): void {
    this.#byId.clear();
    this.#byNative.clear();
    this.#schedulePersist();
  }

  /** Write the window to disk now (a no-op when persistence is disabled). */
  flush(): void {
    if (this.#persistTimer) {
      clearTimeout(this.#persistTimer);
      this.#persistTimer = null;
    }
    this.#persistNow();
  }

  /** Flush and detach the exit hook, e.g. when the owning service is replaced. */
  dispose(): void {
    this.flush();
    if (this.#onExit) process.removeListener('exit', this.#onExit);
  }

  #key(entry: Entry): string {
    return [entry.account, entry.scene, entry.peerId, entry.nativeId].join(KEY_SEPARATOR);
  }

  #hashId(key: string): number {
    const digest = crypto.createHash('md5').update(key).digest();
    // Keep the first bit clear so the id is always a positive int32.
    let candidate = digest.readInt32BE(0) & 0x7fffffff;
    if (candidate === 0) candidate = 1;
    let probe = 0;
    while (this.#byId.has(candidate)) {
      probe += 1;
      candidate = (candidate + probe) & 0x7fffffff;
      if (candidate === 0) candidate = 1;
      if (probe > 64) {
        // Preserve the old probe sequence, but never return an occupied ID.
        for (let offset = 0; offset <= this.#byId.size; offset++) {
          candidate = (candidate + 1) & 0x7fffffff;
          if (candidate === 0) candidate = 1;
          if (!this.#byId.has(candidate)) return candidate;
        }
        throw new Error('MESSAGE_ID_EXHAUSTED: 哈希碰撞后无可用消息 ID');
      }
    }
    return candidate;
  }

  #trim(): void {
    while (this.#byId.size > this.#capacity) {
      const oldest = this.#byId.keys().next();
      if (oldest.done) break;
      const entry = this.#byId.get(oldest.value);
      this.#byId.delete(oldest.value);
      if (entry) this.#byNative.delete(this.#key(entry));
    }
  }

  /**
   * Read the previous window; a missing or corrupt file means a cold start.
   * Version 1 files carry no account: keep the bytes for manual migration and
   * start empty rather than guessing they belong to the next login.
   */
  #restore(file: string): void {
    let saved: Partial<PersistedState> & { version?: unknown; account?: unknown } = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[message-id] RESTORE_FAILED:', error);
      return;
    }
    if (!saved || typeof saved !== 'object') return;

    // The counter is restored even when the scheme changed: ids must never be
    // handed out twice, whether the file matched or not.
    if (typeof saved.seq === 'number' && Number.isSafeInteger(saved.seq) && saved.seq > 0) {
      this.#seq = saved.seq;
    }
    if (typeof saved.account !== 'string' || !saved.account) {
      if (Array.isArray(saved.entries) && saved.entries.length > 0) {
        this.#legacyFile = true;
        console.warn('[message-id] 旧映射文件没有账号归属，已保留为 .legacy，未加载：' + file);
      }
      return;
    }
    const account = saved.account;
    this.#account = account;
    // Numeric ids only mean something within the scheme that issued them.
    if (saved.mode !== this.#mode || !Array.isArray(saved.entries)) return;

    for (const raw of saved.entries) {
      const parsedEntry = readEntry(raw);
      if (!parsedEntry) continue;
      const entry: Entry = { ...parsedEntry.entry, account };
      const key = this.#key(entry);
      if (this.#byId.has(parsedEntry.numericId) || this.#byNative.has(key)) continue;
      this.#byId.set(parsedEntry.numericId, entry);
      this.#byNative.set(key, parsedEntry.numericId);
    }
    this.#trim();
    if (this.#mode !== 'seq') return;
    // A hand-edited file must not make the next register() collide.
    for (const numericId of this.#byId.keys()) {
      if (numericId > this.#seq) this.#seq = numericId;
    }
  }

  #schedulePersist(): void {
    if (!this.#stateFile) return;
    this.#dirty = true;
    // Keep the first timer instead of resetting it: a constant message stream
    // must still reach the disk within a second.
    if (this.#persistTimer) return;
    const timer = setTimeout(() => {
      this.#persistTimer = null;
      this.#persistNow();
    }, PERSIST_DELAY_MS);
    // Persistence must not be the reason the process stays alive; exit flushes.
    timer.unref?.();
    this.#persistTimer = timer;
  }

  /** Move the unowned 1.2.6 file aside exactly once, before the first v2 write. */
  #preserveLegacyFile(target: string): void {
    if (!this.#legacyFile) return;
    try {
      if (fs.existsSync(target)) {
        let backup = `${target}.legacy`;
        if (fs.existsSync(backup)) backup = `${target}.legacy-${Date.now()}`;
        fs.renameSync(target, backup);
        console.warn('[message-id] 旧映射文件已保留，未覆盖：' + backup);
      }
      // Only stop guarding after the old file is safely moved; a failed rename
      // must leave the flag set so the next write retries instead of overwriting.
      this.#legacyFile = false;
    } catch (error) {
      // Failing to move the file must not silently destroy it: skip this write.
      this.#lastPersistError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  #persistNow(): void {
    const target = this.#stateFile;
    if (!target) return;
    if (!this.#dirty) return;
    // Never write an accountless window: it would look like a v1 file on the
    // next start and be preserved instead of restored.
    if (!this.#account) return;
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      this.#preserveLegacyFile(target);
      fs.writeFileSync(temporary, `${JSON.stringify(this.#snapshot(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, target);
      this.#dirty = false;
      if (this.#lastPersistError) console.info('[message-id] 持久化已恢复');
      this.#lastPersistError = '';
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail !== this.#lastPersistError) console.error('[message-id] PERSIST_FAILED:', error);
      this.#lastPersistError = detail;
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Nothing to clean up.
      }
    }
  }

  /** Bounded snapshot in insertion order, newest last. */
  #snapshot(): PersistedState {
    const entries: { numericId: number; nativeId: string; scene: 'private' | 'group'; peerId: string }[] = [];
    for (const [numericId, entry] of this.#byId) {
      entries.push({ numericId, nativeId: entry.nativeId, scene: entry.scene, peerId: entry.peerId });
    }
    return { version: STATE_VERSION, account: this.#account, mode: this.#mode, seq: this.#seq, entries };
  }
}

/** Validate one persisted entry; anything malformed is skipped on purpose. */
function readEntry(raw: unknown): { numericId: number; entry: Omit<Entry, 'account'> } | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as { numericId?: unknown; nativeId?: unknown; scene?: unknown; peerId?: unknown };
  const numericId = item.numericId;
  if (typeof numericId !== 'number' || !Number.isSafeInteger(numericId) || numericId <= 0 || numericId > 0x7fffffff) {
    return null;
  }
  if (typeof item.nativeId !== 'string' || item.nativeId.length === 0) return null;
  if (item.scene !== 'private' && item.scene !== 'group') return null;
  if (typeof item.peerId !== 'string' || item.peerId.length === 0) return null;
  return { numericId, entry: { nativeId: item.nativeId, scene: item.scene, peerId: item.peerId } };
}
