import { beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { initTestRuntimeContext } from './runtime-context.js';
import { HOST_TASK_CANCEL_REQUEST_FILE, readCurrentTaskCancelRequest } from './host-task-cancel.js';

const root = '/tmp/host-task-cancel-test';
beforeEach(() => {
  fs.mkdirSync(root, { recursive: true });
  fs.rmSync(path.join(root, HOST_TASK_CANCEL_REQUEST_FILE), { force: true });
  initTestRuntimeContext({ sessionId: 's1', incarnationId: 'i1' } as any);
});
function write(value: unknown) {
  fs.writeFileSync(path.join(root, HOST_TASK_CANCEL_REQUEST_FILE), JSON.stringify(value));
}
const request = { requestId: 'r1', sessionId: 's1', incarnationId: 'i1', taskId: 't1' };
describe('host task cancel request', () => {
  test('accepts only the matching active task', () => {
    write(request);
    expect(readCurrentTaskCancelRequest(root, { classification: 'task', taskId: 't1' })).toEqual(request);
  });
  test('rejects stale incarnation, another task, chat, and malformed JSON', () => {
    write({ ...request, incarnationId: 'old' });
    expect(readCurrentTaskCancelRequest(root, { classification: 'task', taskId: 't1' })).toBeNull();
    write(request);
    expect(readCurrentTaskCancelRequest(root, { classification: 'task', taskId: 'other' })).toBeNull();
    expect(readCurrentTaskCancelRequest(root, { classification: 'chat', taskId: 't1' })).toBeNull();
    fs.writeFileSync(path.join(root, HOST_TASK_CANCEL_REQUEST_FILE), '{');
    expect(readCurrentTaskCancelRequest(root, { classification: 'task', taskId: 't1' })).toBeNull();
  });
});
