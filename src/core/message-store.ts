import type { Scene, Segment, Sender } from './model.ts';

export interface StoredMessage {
  /** Insertion order, useful for "recent messages" views. */
  readonly seq: number;
  /** Driver native id (recall uses this). */
  readonly nativeId: string;
  /** QQ native sequence; independent of this store's insertion-order seq. */
  readonly nativeSeq?: string;
  /** OneBot id handed to bot frameworks. */
  readonly ob11Id: number;
  readonly scene: Scene;
  readonly peerId: string;
  readonly peerName?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly senderCard?: string;
  readonly senderRole?: Sender['role'];
  /** Epoch seconds. */
  readonly time: number;
  readonly self: boolean;
  /** QQ account that owned the message; a switch clears the window. */
  readonly account: string;
  readonly segments: readonly Segment[];
}

const DEFAULT_CAPACITY = 500;

/**
 * Bounded recent-message cache.
 *
 * OneBot's `get_msg` needs to answer for messages this framework already
 * dispatched, but keeping an unbounded history would turn a stateless connector
 * into a database. A ring buffer of the last N messages is enough for the
 * conversational use cases bots actually have, and it matches the design of the
 * message-id registry (same window, same eviction story).
 */
export class MessageStore {
  #capacity: number;
  readonly #byOb11 = new Map<number, StoredMessage>();
  readonly #order: number[] = [];
  #seq = 0;
  #account = '';

  constructor(capacity = DEFAULT_CAPACITY) {
    this.#capacity = capacity;
  }

  get size(): number {
    return this.#byOb11.size;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get account(): string {
    return this.#account;
  }

  setCapacity(next: number): void {
    if (!Number.isSafeInteger(next) || next < 1) throw new Error('消息保留窗口必须是正整数');
    this.#capacity = next;
    this.#trim();
  }

  /** A real account switch invalidates every stored record. */
  setAccount(next: string): void {
    const account = String(next || '').trim();
    if (!account || account === this.#account) return;
    if (this.#account) this.clear();
    this.#account = account;
  }

  save(input: Omit<StoredMessage, 'seq'>): StoredMessage {
    const record: StoredMessage = { ...input, seq: ++this.#seq };
    const previous = this.#order.indexOf(record.ob11Id);
    if (previous >= 0) this.#order.splice(previous, 1);
    this.#byOb11.set(record.ob11Id, record);
    this.#order.push(record.ob11Id);
    this.#trim();
    return record;
  }

  #trim(): void {
    while (this.#order.length > this.#capacity) {
      const oldest = this.#order.shift();
      if (oldest !== undefined) this.#byOb11.delete(oldest);
    }
  }

  get(ob11Id: number): StoredMessage | undefined {
    const record = this.#byOb11.get(ob11Id);
    if (!record) return undefined;
    if (this.#account && record.account && record.account !== this.#account) return undefined;
    return record;
  }

  recent(limit = 20): StoredMessage[] {
    const count = Math.max(1, Math.min(limit, this.#order.length));
    return this.#order
      .slice(-count)
      .reverse()
      .map((id) => this.#byOb11.get(id))
      .filter((record): record is StoredMessage =>
        record !== undefined && (!this.#account || !record.account || record.account === this.#account));
  }

  clear(): void {
    this.#byOb11.clear();
    this.#order.length = 0;
  }
}
