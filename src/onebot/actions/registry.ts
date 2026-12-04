import { SEND_BUDGET } from '../../core/model.ts';
import { Type, type Static, type TObject, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Logger } from '../../core/logger.ts';
import type { OnebotConfig } from '../../core/config.ts';
import type { MessageIdRegistry } from '../../core/message-id.ts';
import type { MessageStore } from '../../core/message-store.ts';
import type { Stats } from '../../core/stats.ts';
import type { AccountStatus, SendRequestContext } from '../../core/model.ts';
import type { AccountDriver, CapabilityKey } from '../../driver/types.ts';
import type { MediaAccess } from '../media.ts';
import { ActionError, RETCODE } from '../types.ts';
import { DriverError, driverErrorCode, DRIVER_CODES } from '../../driver/errors.ts';

export interface ActionContext {
  readonly sendRequest?: SendRequestContext;
  readonly driver: AccountDriver;
  readonly config: OnebotConfig;
  readonly logger: Logger;
  readonly messageIds: MessageIdRegistry;
  /** Recent messages for `get_msg`. */
  readonly messages: MessageStore;
  readonly media?: MediaAccess;
  readonly stats: Stats;
  readonly selfId: () => number;
  /** QQ uin owning the caches; may outlive a short offline period. */
  readonly account: () => string;
  readonly online: () => boolean;
  readonly status: () => Promise<AccountStatus>;
  readonly startedAt: number;
  readonly version: string;
  /** Invoke another action in the same registry (action composition). */
  readonly call: (name: string, params: Record<string, unknown>) => Promise<unknown>;
}

export interface ActionDefinition<P extends TSchema = TObject, R = unknown> {
  readonly name: string;
  readonly description: string;
  /** Parameter schema; defaults and validation are derived from it. */
  readonly params?: P;
  /** Capabilities that must all be present, otherwise 1200 is returned. */
  readonly requires?: readonly CapabilityKey[];
  readonly timeoutMs?: number;
  readonly outbound?: boolean;
  handle(params: Static<P>, context: ActionContext): Promise<R>;
}

/** Anything a driver can fail with should surface as a failed response. */
export class ActionRegistry {
  readonly #actions = new Map<string, ActionDefinition>();
  readonly #logger: Logger;

  constructor(logger: Logger) {
    this.#logger = logger;
  }

  register<P extends TSchema, R>(definition: ActionDefinition<P, R>): this {
    if (this.#actions.has(definition.name)) throw new Error(`重复注册的动作：${definition.name}`);
    this.#actions.set(definition.name, definition as unknown as ActionDefinition);
    return this;
  }

  has(name: string): boolean {
    return this.#actions.has(normaliseName(name));
  }

  get size(): number {
    return this.#actions.size;
  }

  describe(): Array<{ name: string; description: string; requires: string[] }> {
    return [...this.#actions.values()]
      .map((definition) => ({
        name: definition.name,
        description: definition.description,
        requires: [...(definition.requires ?? [])],
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /**
   * Dispatch one action.
   *
   * `_async` and `_rate_limited` suffixes are accepted because several go-cqhttp
   * era frameworks still append them; they are aliases, not different actions.
   */
  async invoke(name: string, rawParams: unknown, context: ActionContext): Promise<unknown> {
    const actionName = normaliseName(name);
    const definition = this.#actions.get(actionName);
    if (!definition) {
      throw new ActionError(`不支持的 API：${name}`, RETCODE.notFound);
    }
    const missing = (definition.requires ?? []).filter((key) => !context.driver.capabilities[key]);
    if (missing.length > 0) {
      throw new ActionError(
        `${actionName} 暂不支持：当前驱动缺少 ${missing.join(', ')}`,
        RETCODE.unsupported,
      );
    }
    const params = this.#validate(definition, rawParams);
    const request = definition.outbound ? context.sendRequest ?? context.driver.createSendContext?.(Date.now() + SEND_BUDGET.requestMs)
      ?? { deadline: Date.now() + SEND_BUDGET.requestMs, account: context.account(), handedOff: false, cancelled: false }
      : context.sendRequest;
    const invocation: ActionContext = request ? {
      ...context, sendRequest: request,
      call: (name, params) => this.invoke(name, params, invocation),
    } : context;
    const started = performance.now();
    try {
      // 原生调用偶尔会一直不回来；不设上限的话框架会等满 60 秒再报 WS API 超时。
      const data = await withTimeout(definition.handle(params, invocation), definition.timeoutMs ?? ACTION_TIMEOUT_MS,
        actionName, definition.outbound ? request : undefined);
      const elapsed = Math.round(performance.now() - started);
      if (elapsed > 3000) this.#logger.warn('onebot', `${actionName} 较慢：${elapsed}ms`);
      else this.#logger.debug('onebot', `${actionName} ok (${elapsed}ms)`);
      return data;
    } catch (error) {
      if (error instanceof ActionError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const mapped = retcodeForDriverCode(driverErrorCode(error));
      if (mapped !== null) throw new ActionError(message, mapped, {
        code: driverErrorCode(error), retryable: error instanceof DriverError && error.retryable, cause: error,
        submission: error instanceof DriverError && typeof error.details.submission === 'string' ? error.details.submission : undefined,
      });
      if (/OUTBOUND_(QUIET_HOURS|RANDOM_IDLE|QUEUE_EXPIRED)/.test(message)) throw new ActionError(message, RETCODE.forbidden);
      // 同一个动作反复失败（框架轮询、老版本 API）时不要刷屏：60 秒内只记一次。
      const now = Date.now();
      if (now - (this.#warnedAt.get(actionName) ?? 0) > 60_000) {
        this.#warnedAt.set(actionName, now);
        this.#logger.warn('onebot', `${actionName} 失败：${message}`);
      } else {
        this.#logger.debug('onebot', `${actionName} 失败（已节流）：${message}`);
      }
      throw new ActionError(message, RETCODE.server);
    }
  }

  #warnedAt = new Map<string, number>();

  #validate(definition: ActionDefinition, rawParams: unknown): any {
    if (!definition.params) return rawParams ?? {};
    const input = rawParams && typeof rawParams === 'object' ? rawParams : {};
    const withDefaults = Value.Default(definition.params, Value.Clone(input as never)) as unknown;
    const coerced = Value.Convert(definition.params, withDefaults) as unknown;
    const cleaned = Value.Clean(definition.params, coerced) as unknown;
    if (!Value.Check(definition.params, cleaned)) {
      const issues: string[] = [];
      for (const error of Value.Errors(definition.params, cleaned)) {
        const where = error.path === '' ? '参数' : error.path.replace(/^\//, '').replace(/\//g, '.');
        issues.push(`${where} ${error.message}`);
        if (issues.length >= 6) break;
      }
      throw new ActionError(`参数错误：${issues.join('；')}`, RETCODE.badParam);
    }
    return cleaned;
  }
}

/** 单个 OneBot 动作的最长等待时间；发图要上传 CDN，比普通文本慢得多。 */
const ACTION_TIMEOUT_MS = SEND_BUDGET.actionMs;

/**
 * Driver codes -> OneBot retcodes. Exported so tests and other adapters share
 * the mapping instead of re-matching message text.
 */
export function retcodeForDriverCode(code: string): number | null {
  switch (code) {
    case '': return null;
    case DRIVER_CODES.BAD_REQUEST: return RETCODE.badParam;
    case DRIVER_CODES.UNSUPPORTED: return RETCODE.unsupported;
    case DRIVER_CODES.NOT_LOGGED_IN:
    case DRIVER_CODES.NOT_FOUND: return RETCODE.notFound;
    case DRIVER_CODES.FORBIDDEN:
    case DRIVER_CODES.ACCOUNT_MISMATCH:
    case DRIVER_CODES.ACCOUNT_SWITCHED:
    case DRIVER_CODES.QUEUE_EXPIRED:
    case DRIVER_CODES.QUIET_HOURS:
    case DRIVER_CODES.RANDOM_IDLE: return RETCODE.forbidden;
    case DRIVER_CODES.MEDIA_NOT_READY: return RETCODE.mediaNotReady;
    default: return RETCODE.server;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string, request?: SendRequestContext): Promise<T> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      if (request) {
        request.cancelled = true;
        reject(new DriverError(request.handedOff ? DRIVER_CODES.SEND_RESULT_UNKNOWN : DRIVER_CODES.SEND_NOT_SUBMITTED,
          request.handedOff ? '发送等待超时，无法确认结果；请勿自动重试' : '发送请求已过期，尚未交给 bridge',
          { retryable: !request.handedOff }));
      } else reject(new DriverError(DRIVER_CODES.TIMEOUT, label + ' 超时（' + ms + 'ms）'));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function normaliseName(name: string): string {
  return name.replace(/_(async|rate_limited)$/i, '');
}

/* -------------------------------------------------------------------------- */
/* Shared parameter schemas                                                    */
/* -------------------------------------------------------------------------- */

export const MessageSegmentSchema = Type.Record(Type.String(), Type.Unknown());

export const MessageSchema = Type.Union([Type.String(), Type.Array(Type.Unknown())]);

export const UserIdSchema = Type.Number({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export const GroupIdSchema = Type.Number({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export const MessageIdSchema = Type.Number({ minimum: 0 });
