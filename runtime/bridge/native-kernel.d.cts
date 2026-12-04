/**
 * 测试用声明：runtime/bridge/native-kernel.cjs 在 QQ 进程内运行，
 * 这里只暴露测试实际用到的表面（请求事件映射与 uid→uin 解析）。
 */
export declare class NativeKernel {
  readonly sendContract: { readonly version: 1; readonly deadline: true; readonly account_provenance: true; readonly error_semantics: true };
  createSendContext(deadline?: number): NativeSendContext;
  send(input: NativeSendInput): Promise<{ messageId: string }>;
  sendNative(input: NativeSendInput): Promise<{ messageId: string }>;
  sendForward(input: NativeSendInput): Promise<{ messageId: string }>;
  adoptAccount(uin: string): void;
  evictNativeMessage(id: string): void;
  evictMetaMessage(id: string): void;
  forgetMessage(id: string): void;
  trimMetaMessages(): void;
  constructor(options?: {
    wrapperObserved?: () => boolean;
    sessionProvider?: () => unknown;
    sessionAccount?: (session: unknown) => { uin: string } | undefined;
    device?: {
      platform?: NodeJS.Platform;
      env?: NodeJS.ProcessEnv;
      machineIdPath?: string;
      fs?: typeof import('node:fs/promises');
      exit?: (code: number) => void | Promise<void>;
      logger?: Pick<Console, 'warn'>;
    };
  });
  mode: string;
  readonly state: Record<string, any>;
  uin: string;
  nick: string;
  handleBuddyRequests(data: unknown): Promise<void>;
  handleGroupNotifies(notifications: unknown[]): Promise<void>;
  resolveUin(uid: string): Promise<string>;
  uinOfUid(uid: string): string;
  status(): {
    online: boolean;
    messageReady: boolean;
    authorized: boolean;
    accountState: 'authorized' | 'signed_out' | 'unknown';
    msf: number;
    idleMs: number;
    lastMsgAt: number;
    uin: string;
    nick: string;
    avatar: string;
    loginAt: number;
  };
  onNativeMessage(message: unknown): void;
  attachMessages(): void;
  start(emit: (event: unknown) => void): Promise<void>;
  stop(): Promise<void>;
  bindingValid(): boolean;
  invalidateBinding(): void;
  invalidateSession(): void;
  getMessage(msgId: string, peer?: { chatType: number; peerUid: string; guildId: string }): Promise<any>;
  mediaProbe(messageId: string, kind?: string, selector?: string): Promise<{
    ok: boolean; path: string; size: number; channel: string; errors: unknown[];
  }>;
  cacheMessage(message: any): any;
  configureOutbound(config: Record<string, unknown>): Record<string, unknown>;
  outboundStatus(): Record<string, unknown>;
  readonly deviceCapabilities: { read: boolean; write: boolean; restart: boolean };
  deviceStatus(): Promise<Record<string, unknown>>;
  devicePreview(mac: string): Promise<{ mac: string; machineId: string | null; guid: string; guidBasis: 'machine-id' | 'empty-machine-id' }>;
  deviceRandom(): ReturnType<NativeKernel['devicePreview']>;
  deviceSave(mac: string): Promise<{ changed: boolean; mac: string; guid: string; guidBasis: 'machine-id' | 'empty-machine-id'; backup: string | null; restartRequired: boolean }>;
  deviceRemove(): Promise<{ removed: boolean; backup: string | null; restartRequired: boolean }>;
  deviceBackups(): Promise<{ items: Array<{ name: string; createdAt: string; size: number; valid: boolean }> }>;
  deviceBackup(): Promise<{ name: string; createdAt: string; size: number; valid: boolean }>;
  deviceRestore(name: string): Promise<{ restored: true; mac: string; guid: string; guidBasis: 'machine-id' | 'empty-machine-id'; backup: string | null; restartRequired: true }>;
  deviceRestart(): Promise<{ accepted: true }>;
  finishDeviceRestart(): void | Promise<void>;
  /** 文件/视频出站：RichMedia 复制 + 元素构造。 */
  buildFileElement(rawFile: string, rawName?: string): Promise<any>;
  buildVideoElement(rawFile: string, rawName?: string, duration?: number): Promise<any>;
  /** 合并转发展开：getMultiMsg(parentPeer, 最外层id, msgId)。 */
  getForward(msgId: string): Promise<any[] | null>;
}

export declare const ELEMENT_TEXT: number;
export interface NativeSendContext {
  account?: string;
  generation?: number;
  deadline?: number;
  started?: boolean;
  cancelled?: boolean;
  submitted: boolean;
  root?: NativeSendContext;
}
export interface NativeSendInput {
  scene: 'private' | 'group';
  peerId: string;
  segments: readonly { type: string; data: Readonly<Record<string, unknown>> }[];
  nativeElements?: unknown[];
  requestContext?: NativeSendContext;
}
export declare const ELEMENT_PIC: number;
