import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { SEND_BUDGET, SEND_CONTRACT_VERSION } from '../src/core/model.ts';
import { describeSendCompatibility } from '../src/driver/bridge/contract.ts';
import { BridgeOperations } from '../src/driver/bridge/operations.ts';
import { DRIVER_CODES } from '../src/driver/errors.ts';
import type { RuntimeState } from '../src/driver/runtime-state.ts';
import type { BridgeTransport } from '../src/driver/bridge/transport.ts';
import type { BridgeEvents } from '../src/driver/bridge/events.ts';
import type { SendContractCapabilities } from '../src/driver/types.ts';
import { ActionError, RETCODE, failedResponse } from '../src/onebot/types.ts';

interface NativeState {
  uin: string;
  accountGeneration: number;
  loginSucceeded: boolean;
  msgService: object;
  stopped: boolean;
}
interface NativeContext {
  deadline?: number;
  root?: NativeContext;
  submitted: boolean;
}
const require = createRequire(import.meta.url);
const timing = require('../runtime/bridge/kernel/timing.cjs') as {
  SEND_CONTRACT: SendContractCapabilities;
  SEND_BUDGET: { totalMs: number; queueWaitMs: number; operationMs: number; uploadMs: number;
    submitMs: number; confirmMs: number; transportMs: number; actionMs: number };
  createSendContext(state: NativeState, deadline?: number): NativeContext;
  childSendContext(context: NativeContext): NativeContext;
  startSendContext(context: NativeContext): void;
  sendStep(state: NativeState, context: NativeContext, cap: number, reserve: number,
    operation: () => unknown, submits?: boolean): Promise<unknown>;
};
const { describeCapabilities } = require('../runtime/bridge/capabilities.mjs') as {
  describeCapabilities(kernel: Record<string, unknown>): {
    capabilities: Record<string, unknown>; features: Record<string, boolean>;
  };
};

test('Fox 与原生预算必须配套，传输余量和动作上限不能漂移', () => {
  const native = timing.SEND_BUDGET;
  assert.deepEqual({ request: native.totalMs, queue: native.queueWaitMs, prepare: native.uploadMs,
    transport: native.transportMs, action: native.actionMs },
  { request: SEND_BUDGET.requestMs, queue: SEND_BUDGET.queueMs, prepare: SEND_BUDGET.prepareMs,
    transport: SEND_BUDGET.transportMs, action: SEND_BUDGET.actionMs });
  assert.equal(native.queueWaitMs + native.operationMs, native.totalMs);
  assert.equal(native.transportMs - native.totalMs, SEND_BUDGET.responseGraceMs);
  assert.ok(native.transportMs < native.actionMs);
  assert.ok(native.confirmMs < native.submitMs);
});

test('发送契约独立于 contract 3，不能由整数或单个支持位推断', () => {
  assert.equal(timing.SEND_CONTRACT.version, SEND_CONTRACT_VERSION);
  assert.equal(describeSendCompatibility({}).state, 'unsupported');
  assert.equal(describeSendCompatibility({ send_contract: timing.SEND_CONTRACT }).state, 'compatible');
  assert.equal(describeSendCompatibility({ send_contract: { ...timing.SEND_CONTRACT, deadline: false } }).state, 'incompatible');
  assert.equal(describeSendCompatibility({ send_contract: { ...timing.SEND_CONTRACT, version: 99 } }).state, 'incompatible');
  const report = describeCapabilities({ sendContract: timing.SEND_CONTRACT });
  assert.deepEqual(report.capabilities.send_contract, timing.SEND_CONTRACT);
  assert.equal('send_contract' in report.features, false);
  assert.equal('send_contract' in describeCapabilities({}).capabilities, false);
});

test('未声明契约的 bridge 在 Fox 发送前被拒绝，不进入 HTTP 或旧发送降级', async () => {
  let calls = 0;
  const state = { accountOwner: '10001', accountGeneration: 0, instance: 'rt-1',
    status: { uin: '10001', online: true }, caps: {} } as unknown as RuntimeState;
  const transport = { request: async () => { calls++; return { message_id: 'unexpected' }; } } as unknown as BridgeTransport;
  const operations = new BridgeOperations(state, transport, {} as BridgeEvents);
  await assert.rejects(operations.sendMessage({ scene: 'private', peerId: '20001',
    segments: [{ type: 'text', data: { text: 'must not dispatch' } }] }),
  (error: unknown) => (error as { code?: string }).code === DRIVER_CODES.UNSUPPORTED);
  assert.equal(calls, 0);
});

function state(): NativeState {
  return { uin: '10001', accountGeneration: 0, loginSucceeded: true, msgService: {}, stopped: false };
}

test('转发子请求沿用截止时间，过期后不会开始 QQ 调用', async () => {
  const current = state();
  const root = timing.createSendContext(current, Date.now() + 5000);
  timing.startSendContext(root);
  const before = root.deadline;
  const child = timing.childSendContext(root);
  timing.startSendContext(child);
  assert.equal(root.deadline, before);
  root.deadline = Date.now() - 1;
  let calls = 0;
  await assert.rejects(timing.sendStep(current, child, 1000, 0, () => { calls++; }, true),
    (error: unknown) => (error as { code?: string }).code === 'SEND_NOT_SUBMITTED');
  assert.equal(calls, 0);
});

test('账号回到相同号码也不能使旧代次请求复活', async () => {
  const current = state();
  const request = timing.createSendContext(current);
  current.accountGeneration += 2;
  let calls = 0;
  await assert.rejects(timing.sendStep(current, request, 1000, 0, () => { calls++; }, true),
    (error: unknown) => (error as { code?: string }).code === 'BRIDGE_ACCOUNT_SWITCHED');
  assert.equal(calls, 0);
});

test('已开始 QQ 提交的超时仍是结果未知，OneBot 扩展字段不丢失', async () => {
  const current = state();
  const request = timing.createSendContext(current);
  await assert.rejects(timing.sendStep(current, request, 1000, 0,
    () => Promise.reject(Object.assign(new Error('late native result'), { code: 'NATIVE_TIMEOUT' })), true),
  (error: unknown) => (error as { code?: string; retryable?: boolean }).code === 'SEND_RESULT_UNKNOWN' &&
    (error as { retryable?: boolean }).retryable === false);
  const response = failedResponse(new ActionError('unknown', RETCODE.server,
    { code: DRIVER_CODES.SEND_RESULT_UNKNOWN, retryable: false }), 'echo-1');
  assert.equal(response.status, 'failed');
  assert.equal(response.retcode, 1500);
  assert.equal(response.code, 'SEND_RESULT_UNKNOWN');
  assert.equal(response.submission, 'unknown');
  assert.equal(response.retryable, false);
  assert.equal(response.echo, 'echo-1');
});
