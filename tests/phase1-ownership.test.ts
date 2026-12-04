import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { MessageIdRegistry } from '../src/core/message-id.ts';
import { MessageStore } from '../src/core/message-store.ts';
import { mediaReference, parseMediaReference } from '../src/onebot/media.ts';
import { DRIVER_CODES } from '../src/driver/errors.ts';
import { retcodeForDriverCode } from '../src/onebot/actions/registry.ts';
import { RETCODE } from '../src/onebot/types.ts';

const require = createRequire(import.meta.url);
const runtimeErrors = require('../runtime/bridge/kernel/errors.cjs') as {
  CODES: Record<string, string>;
  BridgeError: new (code: string, message: string, options?: Record<string, unknown>) => Error & { code: string; statusCode: number; retryable: boolean };
  statusOf: (error: unknown) => number;
};
const { MessagesDomain } = require('../runtime/bridge/kernel/messages.cjs') as {
  MessagesDomain: new (ctx: unknown) => {
    cacheMessage(message: unknown): unknown;
    onNativeMessage(message: unknown): void;
    evictNativeMessage(id: string): void;
    evictMetaMessage(id: string): void;
  };
};

function tempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duskfox-phase1-'));
  return path.join(dir, name);
}

test('消息 ID 窗口绑定账号：换号清空，同号恢复', () => {
  const registry = new MessageIdRegistry('hash', 100, null);
  registry.setAccount('10001');
  const first = registry.register('native-1', 'private', '20001');
  assert.equal(registry.resolve(first)?.account, '10001');

  registry.setAccount('10002');
  assert.equal(registry.size, 0);
  assert.equal(registry.resolve(first), null);
  const second = registry.register('native-1', 'private', '20001');
  assert.notEqual(second, first);
  assert.equal(registry.resolve(second)?.account, '10002');
});

test('消息 ID 落盘带账号，重启后只恢复同一账号', () => {
  const file = tempFile('message-ids.json');
  const first = new MessageIdRegistry('hash', 100, file);
  first.setAccount('10001');
  const id = first.register('native-1', 'private', '20001');
  first.flush();

  const restored = new MessageIdRegistry('hash', 100, file);
  assert.equal(restored.account, '10001');
  assert.equal(restored.resolve(id)?.nativeId, 'native-1');

  restored.setAccount('10002');
  assert.equal(restored.size, 0, '换号后不得沿用旧映射');
});

test('没有账号归属的旧映射文件不冒认，写新文件前保留原文件', () => {
  const file = tempFile('message-ids.json');
  const legacy = {
    version: 1,
    mode: 'hash',
    seq: 7,
    entries: [{ numericId: 123, nativeId: 'old', scene: 'private', peerId: '1' }],
  };
  fs.writeFileSync(file, JSON.stringify(legacy));

  const registry = new MessageIdRegistry('hash', 100, file);
  assert.equal(registry.size, 0, '旧文件没有账号，不能加载为当前账号');
  registry.setAccount('10001');
  const id = registry.register('fresh', 'private', '2');
  registry.flush();

  const backup = file + '.legacy';
  assert.equal(fs.existsSync(backup), true, '旧文件必须原样保留');
  assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), legacy);
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as { account: string; entries: { numericId: number }[] };
  assert.equal(written.account, '10001');
  assert.equal(written.entries.some((entry) => entry.numericId === id), true);
});

test('消息缓存窗口：换号清空，容量可配置', () => {
  const store = new MessageStore(2);
  store.setAccount('10001');
  const base = {
    account: '10001', scene: 'private' as const, peerId: '1', senderId: '1', time: 1, self: false, segments: [],
  };
  const a = store.save({ ...base, nativeId: 'a', ob11Id: 1 });
  store.save({ ...base, nativeId: 'b', ob11Id: 2 });
  store.save({ ...base, nativeId: 'c', ob11Id: 3 });
  assert.equal(store.get(a.ob11Id), undefined, '超窗口的记录被逐出');
  assert.equal(store.size, 2);

  store.setAccount('10002');
  assert.equal(store.size, 0);
});

test('媒体引用带账号，旧三元组仍可解析', () => {
  const current = mediaReference('m1', 'image', '2', '10001');
  assert.deepEqual(parseMediaReference(current), { nativeId: 'm1', kind: 'image', selector: '2', account: '10001' });

  const legacy = 'dfm:' + Buffer.from(JSON.stringify(['m2', 'file', ''])).toString('base64url');
  assert.deepEqual(parseMediaReference(legacy), { nativeId: 'm2', kind: 'file', selector: '', account: '' });
});

test('驱动错误码映射到稳定 retcode，不依赖中文文案', () => {
  assert.equal(retcodeForDriverCode(DRIVER_CODES.SEND_RESULT_UNKNOWN), RETCODE.server);
  assert.equal(retcodeForDriverCode(DRIVER_CODES.SEND_NOT_SUBMITTED), RETCODE.server);
  assert.equal(retcodeForDriverCode(DRIVER_CODES.MEDIA_NOT_READY), RETCODE.mediaNotReady);
  assert.equal(retcodeForDriverCode(DRIVER_CODES.UNSUPPORTED), RETCODE.unsupported);
  assert.equal(retcodeForDriverCode(DRIVER_CODES.NOT_FOUND), RETCODE.notFound);
  assert.equal(retcodeForDriverCode(DRIVER_CODES.ACCOUNT_MISMATCH), RETCODE.forbidden);
  assert.equal(retcodeForDriverCode(''), null);
});

test('桥接错误状态：结果未知 202、未提交 504、不支持 501', () => {
  assert.equal(runtimeErrors.CODES.SEND_RESULT_UNKNOWN, 'SEND_RESULT_UNKNOWN');
  const unknown = new runtimeErrors.BridgeError(runtimeErrors.CODES.SEND_RESULT_UNKNOWN, 'unknown');
  assert.equal(unknown.statusCode, 202);
  const notSubmitted = new runtimeErrors.BridgeError(runtimeErrors.CODES.SEND_NOT_SUBMITTED!, 'not submitted', { retryable: true });
  assert.equal(runtimeErrors.statusOf(notSubmitted), 504);
  assert.equal(notSubmitted.retryable, true);
  const unsupported = new runtimeErrors.BridgeError(runtimeErrors.CODES.UNSUPPORTED!, 'unsupported');
  assert.equal(unsupported.statusCode, 501);
});

test('自消息回显只记录不上报，同一入站消息只发一次', () => {
  const state: Record<string, any> = {
    uin: '10001',
    retention: { native: 2000, meta: 2000, reply: 5000, forward: 5000, media: 2000 },
    lastMsgAt: 0,
    probe: {},
    nativeMessages: new Map(),
    replySources: new Map(),
    forwardOwners: new Map(),
    peerByMsgId: new Map(),
    metaByMsgId: new Map(),
    mediaPaths: new Map(),
    groupsSeen: new Map(),
    uinByUid: new Map(),
    nickByUin: new Map(),
    emitted: [] as unknown[],
  };
  state.emit = (event: unknown) => state.emitted.push(event);
  const kernel = {
    scheduleMetaFlush: () => {},
    rememberNativeShape: () => {},
    markOnline: () => {},
    warmGroupMembers: () => {},
  };
  const domain = new MessagesDomain({ state, kernel });

  domain.onNativeMessage({
    msgId: 'self-1', senderUin: '10001', chatType: 1, peerUid: '20001',
    elements: [{ elementType: 1, textElement: { content: 'self echo' } }],
  });
  assert.equal(state.emitted.length, 0, '自己的消息不重复上报');

  const incoming = {
    msgId: 'in-1', senderUin: '20001', senderUid: 'u_1', chatType: 1, peerUid: '20001',
    elements: [{ elementType: 1, textElement: { content: 'hello' } }],
  };
  domain.onNativeMessage(incoming);
  domain.onNativeMessage(incoming);
  assert.equal(state.emitted.length, 1, '重复回调只发一次');
});

test('逐出原生消息会清掉回复来源、转发归属和相关媒体路径', () => {
  const state: Record<string, any> = {
    retention: { native: 2000, meta: 2000, reply: 5000, forward: 5000, media: 2000 },
    nativeMessages: new Map(),
    replySources: new Map(),
    forwardOwners: new Map(),
    peerByMsgId: new Map(),
    metaByMsgId: new Map(),
    mediaPaths: new Map(),
  };
  const domain = new MessagesDomain({ state, kernel: {} });
  domain.cacheMessage({
    msgId: 'root', chatType: 1, peerUid: '20001',
    elements: [
      { replyElement: { sourceMsgIdInRecords: 'target-1' } },
      { multiForwardMsgElement: { resId: 'res-1' } },
    ],
  });
  state.mediaPaths.set('element:root:el-1', { path: '/tmp/x' });
  assert.equal(state.replySources.has('target-1'), true);
  assert.equal(state.forwardOwners.has('res-1'), true);

  domain.evictNativeMessage('root');
  assert.equal(state.nativeMessages.has('root'), false);
  assert.equal(state.replySources.has('target-1'), false);
  assert.equal(state.forwardOwners.has('res-1'), false);
  assert.equal(state.mediaPaths.has('element:root:el-1'), false);
});

test('原生与元数据任一仍保留时，另一窗口逐出不能提前删除 peer', () => {
  const state = {
    retention: { native: 2, meta: 1, reply: 5, forward: 5, media: 5 },
    nativeMessages: new Map(), metaByMsgId: new Map(), peerByMsgId: new Map(),
    replySources: new Map(), forwardOwners: new Map(), mediaPaths: new Map(),
  };
  const domain = new MessagesDomain({ state, kernel: {} });
  domain.cacheMessage({ msgId: 'm1', chatType: 1, peerUid: '20001', elements: [] });
  state.metaByMsgId.set('m1', { peerUid: '20001', chatType: 1 });
  domain.evictMetaMessage('m1');
  assert.equal(state.peerByMsgId.has('m1'), true);
  state.metaByMsgId.set('m1', { peerUid: '20001', chatType: 1 });
  domain.evictNativeMessage('m1');
  assert.equal(state.peerByMsgId.has('m1'), true);
  domain.evictMetaMessage('m1');
  assert.equal(state.peerByMsgId.has('m1'), false);
});
