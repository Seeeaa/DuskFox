import path from 'node:path';
import fs from 'node:fs';
import nodemailer from 'nodemailer';
import { Type, type Static } from '@sinclair/typebox';
import { normalise, writeJsonAtomic } from './core/config.ts';
import type { Logger } from './core/logger.ts';
import type { AccountStatus } from './core/model.ts';
import { formatErrorDetail } from './core/error-detail.ts';

const Schema = Type.Object({
  host: Type.String({ default: '' }),
  port: Type.Integer({ default: 465, minimum: 1, maximum: 65535 }),
  secure: Type.Boolean({ default: true }),
  username: Type.String({ default: '' }),
  password: Type.String({ default: '' }),
  from: Type.String({ default: '' }),
  to: Type.String({ default: '' }),
  online: Type.Boolean({ default: false }),
  offline: Type.Boolean({ default: false }),
  error: Type.Boolean({ default: false }),
});

type Settings = Static<typeof Schema>;
const defaults = (): Settings => normalise(Schema, {});

export class SmtpNotifications {
  readonly #file: string;
  readonly #logger: Logger;
  #settings: Settings;
  #lastOnline: boolean | null = null;
  #offlineTimer: NodeJS.Timeout | null = null;
  #lastErrorAt = 0;
  #lastStatus: AccountStatus | undefined;
  #lastOnlineAt = 0;
  #offlineSince = 0;
  #lastErrorContext: { at: number; module: string; detail: string } | undefined;

  constructor(configDir: string, logger: Logger) {
    this.#file = path.join(configDir, 'notify.json');
    this.#logger = logger;
    this.#settings = fs.existsSync(this.#file)
      ? normalise(Schema, JSON.parse(fs.readFileSync(this.#file, 'utf8')))
      : defaults();
    if (!fs.existsSync(this.#file)) writeJsonAtomic(this.#file, this.#settings);
  }

  publicSettings(): Omit<Settings, 'password'> & { passwordConfigured: boolean } {
    const { password, ...rest } = this.#settings;
    return { ...rest, passwordConfigured: Boolean(password) };
  }

  update(input: Record<string, unknown>): void {
    const password = input.password ? String(input.password) : this.#settings.password;
    const next = normalise(Schema, { ...this.#settings, ...input, password });
    this.#settings = next;
    writeJsonAtomic(this.#file, next);
    this.#logger.info('notify', '邮件通知配置已保存');
  }

  async test(): Promise<void> {
    await this.#send('DuskFox 测试邮件', 'SMTP 配置可用。此邮件由控制台手动发送。');
  }

  state(online: boolean, status?: AccountStatus): void {
    if (status) this.#lastStatus = { ...status };
    if (online) this.#lastOnlineAt = Date.now();
    if (this.#lastOnline === null) {
      this.#lastOnline = online;
      return;
    }
    if (this.#lastOnline === online) return;
    this.#lastOnline = online;
    if (this.#offlineTimer) clearTimeout(this.#offlineTimer);
    this.#offlineTimer = null;
    if (online) {
      if (this.#settings.online) void this.#deliver('账号上线', `QQ 消息会话已连接。\n${this.#statusText()}`);
      return;
    }
    this.#offlineSince = Date.now();
    if (this.#settings.offline) {
      this.#offlineTimer = setTimeout(() => {
        if (!this.#lastOnline) void this.#deliver('账号掉线', this.#offlineText());
      }, 30_000);
      this.#offlineTimer.unref?.();
    }
  }

  runtimeError(error: unknown, module = 'runtime', at = Date.now()): void {
    const detail = formatErrorDetail(error);
    this.#lastErrorContext = { at, module, detail };
    if (!this.#settings.error || Date.now() - this.#lastErrorAt < 600_000) return;
    this.#lastErrorAt = Date.now();
    const summary = detail.split(/\r?\n/).find(line => line.trim())?.slice(0, 120) ?? '无具体错误内容';
    void this.#deliver(`运行错误 [${module}] ${summary}`, [
      `模块：${module}`, `发生时间：${new Date(at).toISOString()}`,
      this.#statusText(), '', '完整错误内容：', detail,
    ].join('\n'));
  }

  #statusText(): string {
    const status = this.#lastStatus;
    const flag = (value: boolean | undefined): string => value === undefined ? '未提供' : value ? '是' : '否';
    return [
      `账号：${status?.uin || '尚未确认'}`,
      `昵称：${status?.nick || '未提供'}`,
      `账号状态：${status?.state || '未知'}`,
      `QQ 在线：${flag(status?.online ?? this.#lastOnline ?? undefined)}`,
      `会话状态：${status?.sessionState || '未提供'}`,
      `桥接可达：${flag(status?.bridgeReachable)}`,
      `消息服务就绪：${flag(status?.messageReady)}`,
      `状态说明：${status?.detail?.trim() || '上游未提供具体错误内容。'}`,
      ...(this.#lastOnlineAt ? [`最后观察到在线：${new Date(this.#lastOnlineAt).toISOString()}`] : []),
    ].join('\n');
  }

  #offlineText(): string {
    const recent = this.#lastErrorContext;
    return [
      'QQ 消息会话已断开超过 30 秒。',
      `断开检测时间：${new Date(this.#offlineSince).toISOString()}`,
      `持续时间：${Math.floor((Date.now() - this.#offlineSince) / 1000)} 秒`,
      this.#statusText(),
      ...(recent && Date.now() - recent.at <= 300_000 ? [
        '', `最近运行错误：[${recent.module}] ${new Date(recent.at).toISOString()}`, recent.detail,
      ] : []),
    ].join('\n');
  }

  stop(): void {
    if (this.#offlineTimer) clearTimeout(this.#offlineTimer);
    this.#offlineTimer = null;
  }

  async #deliver(subject: string, content: string): Promise<void> {
    try {
      await this.#send(`DuskFox · ${subject}`, content);
      this.#logger.info('notify', `${subject}邮件已发送`);
    } catch (error) {
      this.#logger.warn('notify', `${subject}邮件发送失败：${mailErrorDetail(error)}`);
    }
  }

  async #send(subject: string, content: string): Promise<void> {
    const s = this.#settings;
    if (!s.host || !s.to || !s.from || !s.username || !s.password) {
      throw new Error('请填写 SMTP 主机、发件人、收件人、账号和授权码');
    }
    const transport = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.secure,
      requireTLS: !s.secure,
      auth: { user: s.username, pass: s.password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    await transport.sendMail({ from: s.from, to: s.to, subject, text: `${content}\n\n时间：${new Date().toISOString()}` });
  }
}

export function mailErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code;
  return 'SMTP_ERROR';
}

export function mailErrorDetail(error: unknown): string {
  return `[${mailErrorCode(error)}] ${formatErrorDetail(error)}`;
}
