import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexAdapter, isValidUuid } from '../codex-adapter.js';

function adapterWith(handler) {
  const calls = [];
  const adapter = createCodexAdapter({
    platform: 'win32',
    execFileImpl(file, args, options, callback) {
      calls.push({ file, args, options });
      handler(file, args, options, callback);
    }
  });
  return { adapter, calls };
}

test('UUID validation accepts a thread UUID and rejects junk', () => {
  assert.equal(isValidUuid('01a2ccd8-004c-7462-99e1-a8ee1826ec31'), true);
  assert.equal(isValidUuid('not-a-uuid'), false);
  assert.equal(isValidUuid(''), false);
});

test('availability check matches Codex desktop or codex processes', async () => {
  const present = adapterWith((file, args, options, callback) => {
    callback(null, '"ChatGPT.exe","34560","Console","1","312,344 K"\r\n', '');
  });
  assert.equal(await present.adapter.isRunning(), true);
  assert.equal(present.calls[0].file, 'tasklist');
  assert.equal(present.calls[0].args[0], '/NH');

  const absent = adapterWith((file, args, options, callback) => {
    callback(null, '"explorer.exe","1","Console","1","1 K"\r\n', '');
  });
  assert.equal(await absent.adapter.isRunning(), false);
});

test('version check requires the configured version', async () => {
  const good = adapterWith((file, args, options, callback) => callback(null, 'codex-cli 0.180.0-alpha.5.1\n', ''));
  assert.deepEqual((await good.adapter.checkVersion('codex.exe', '0.180.0-alpha.5.1')).ok, true);
  assert.deepEqual(good.calls[0].args, ['--version']);

  const bad = adapterWith((file, args, options, callback) => callback(null, 'codex-cli 0.130.0-alpha.5\n', ''));
  const result = await bad.adapter.checkVersion('codex.exe', '0.180.0-alpha.5.1');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'codex-version-mismatch');
});

test('queue uses the exact argv (no --resume), parses the receipt and keeps multiline text as one arg', async () => {
  const message = '[session-bus | 卡扣 → Codex | external | 00:50 | kind=decision | ref=t | hop=1]\nline 2';
  const { adapter, calls } = adapterWith((file, args, options, callback) => callback(null, 'Queued message 01a2cd02-64c4-78f3-9b61-56f183b2cca7 for thread 01a2ccd8-004c-7462-99e1-a8ee1826ec31.\n', ''));
  const result = await adapter.queue({ binary: 'codex.exe', threadId: '01a2ccd8-004c-7462-99e1-a8ee1826ec31', message, timeoutMs: 45000 });
  assert.equal(result.status, 'queued');
  assert.equal(result.queueId, '01a2cd02-64c4-78f3-9b61-56f183b2cca7');
  assert.equal(result.wake, 'not-attempted');
  assert.deepEqual(calls[0].args, ['queue', '--thread', '01a2ccd8-004c-7462-99e1-a8ee1826ec31', '--message', message]);
  assert.equal(calls[0].args.includes('--resume'), false);
  assert.equal(calls[0].options.shell, undefined);
});

test('a queue receipt with a resume warning is queued but wake is unconfirmed', async () => {
  const { adapter } = adapterWith((file, args, options, callback) => callback(
    null,
    'Queued message m1 for thread 01a2ccd8-004c-7462-99e1-a8ee1826ec31.\n',
    'Warning: message was queued, but could not resume thread 01a2ccd8-004c-7462-99e1-a8ee1826ec31: start a local daemon\n'
  ));
  const result = await adapter.queue({ binary: 'codex.exe', threadId: '01a2ccd8-004c-7462-99e1-a8ee1826ec31', message: 'x' });
  assert.equal(result.status, 'queued');
  assert.equal(result.wake, 'unconfirmed');
  assert.match(result.warning, /could not resume/);
});

test('after-spawn ambiguity is deliveryUnknown, never failed; pre-spawn ENOENT is failed', async () => {
  const timeout = adapterWith((file, args, options, callback) => {
    const error = new Error('timed out');
    error.killed = true;
    error.signal = 'SIGTERM';
    callback(error, '', '');
  });
  assert.equal((await timeout.adapter.queue({ binary: 'codex.exe', threadId: 'x', message: 'm' })).status, 'deliveryUnknown');

  const nonzero = adapterWith((file, args, options, callback) => {
    const error = new Error('exit 1');
    error.code = 1;
    callback(error, '', 'some error');
  });
  const unknown = await nonzero.adapter.queue({ binary: 'codex.exe', threadId: 'x', message: 'm' });
  assert.equal(unknown.status, 'deliveryUnknown');

  const noReceipt = adapterWith((file, args, options, callback) => callback(null, '', ''));
  assert.equal((await noReceipt.adapter.queue({ binary: 'codex.exe', threadId: 'x', message: 'm' })).status, 'deliveryUnknown');

  const missing = adapterWith((file, args, options, callback) => {
    const error = new Error('not found');
    error.code = 'ENOENT';
    callback(error, '', '');
  });
  const failed = await missing.adapter.queue({ binary: 'missing.exe', threadId: 'x', message: 'm' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'codex-adapter-unavailable');
});
