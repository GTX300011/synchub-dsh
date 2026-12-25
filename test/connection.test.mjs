import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isReconnectableSyncError, normalizeConnectionLogEntry,
  CONNECTION_INTERRUPTED, CONNECTION_RESTORED,
} from '../connection.mjs';
import { SyncLogStore } from '../sync_log.mjs';

test('reconnectable WebSocket errors are recognized while fatal auth errors stay failures', () => {
  const transient = [
    Object.assign(new Error('request failed'), { code: 'network_error' }),
    new Error('WebSocket disconnected (1006)'),
    new Error('WebSocket is not connected'),
    new Error('WebSocket connect timed out'),
  ];
  for (const error of transient) assert.equal(isReconnectableSyncError(error), true, error.message);
  for (const error of [
    Object.assign(new Error('invalid token'), { code: 'unauthorized', status: 401 }),
    Object.assign(new Error('token rotated'), { code: 'token_rotated' }),
    new Error('unexpected local failure'),
    null,
  ]) assert.equal(isReconnectableSyncError(error), false, error?.message);
});

test('legacy disconnect errors reload as neutral info and leave the error counter alone', () => {
  const old = {
    id: 1, timestamp: 1000, type: 'info', category: 'connection', action: '连接断开',
    status: 'error', message: '正在自动重连…', categoryLabel: '连接',
  };
  const normalized = normalizeConnectionLogEntry(old);
  assert.equal(normalized.status, 'info');
  assert.equal(normalized.type, 'info');
  assert.equal(normalized.action, '连接暂时中断');
  assert.equal(old.status, 'error', 'does not mutate the input object');

  const fatal = {
    id: 2, timestamp: 2000, type: 'error', category: 'connection', action: '连接已停止',
    status: 'error', message: 'token invalid', categoryLabel: '连接',
  };
  assert.equal(normalizeConnectionLogEntry(fatal), fatal);
  assert.equal(CONNECTION_INTERRUPTED.status, 'info');
  assert.equal(CONNECTION_RESTORED.status, 'info');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synchub-dsh-log-'));
  const file = path.join(dir, 'sync-log-test.jsonl');
  try {
    fs.writeFileSync(file, [old, fatal].map(row => JSON.stringify(row)).join('\n') + '\n');
    const store = new SyncLogStore({ filePath: file });
    assert.equal(store.logs.length, 2);
    assert.equal(store.errorCount(), 1);
    const rotated = new SyncLogStore({ filePath: path.join(dir, 'missing.jsonl') });
    rotated.record(CONNECTION_INTERRUPTED);
    rotated.record(CONNECTION_RESTORED);
    assert.equal(rotated.errorCount(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
