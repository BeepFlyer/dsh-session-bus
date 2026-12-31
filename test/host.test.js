import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// Isolate the bus store before importing the plugin (BUS_DIR is read at module load).
const busDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-bus-test-'));
process.env.BUS_DIR = busDir;
process.env.BUS_TOKEN = 'test-owner-token';
process.env.BUS_SEND_TOKEN = 'test-send-token';
fs.writeFileSync(
  path.join(busDir, 'settings.json'),
  JSON.stringify({ version: 1, maxHop: 3, maxPerMinute: 100, minIntervalMs: 0, defaultTtlSeconds: 1800, hmacEnabled: false, hmacSecret: null }, null, 2) + '\n',
  'utf8'
);

const { apply } = await import('../index.js?test=' + Date.now());

const tools = new Map();
const effects = [];
const agents = new Map();
const routes = new Map();

function fakeAgent(id, status) {
  const inbox = {
    nextTurn: [],
    nextStep: [],
    replace(messageId, message) {
      for (const list of [inbox.nextTurn, inbox.nextStep]) {
        const index = list.findIndex((candidate) => candidate.id === messageId);
        if (index >= 0) {
          list[index] = message;
          return true;
        }
      }
      return false;
    },
    remove(messageId) {
      for (const list of [inbox.nextTurn, inbox.nextStep]) {
        const index = list.findIndex((candidate) => candidate.id === messageId);
        if (index >= 0) {
          list.splice(index, 1);
          return true;
        }
      }
      return false;
    }
  };
  return {
    id,
    status,
    inbox,
    session: { id },
    followup(message) {
      inbox.nextTurn.push(message);
    },
    steer(message) {
      inbox.nextStep.push(message);
    },
    cancel() {}
  };
}

const c = {
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === 'function') effects.push(dispose);
    return dispose;
  },
  webServer: {
    register: (route) => {
      routes.set(route.path, route);
      return () => {};
    },
    getOrigin: () => 'http://127.0.0.1:12345'
  },
  connection: { fetch: { register: () => () => {} } },
  tools: {
    register(tool) {
      tools.set(tool.name, tool);
      return () => {};
    }
  },
  agents: { get: (id) => agents.get(id) },
  sessions: { flush: async () => true },
  sessionController: { resolveAgent: async (id) => ({ agent: agents.get(id) }) },
  logger: { info() {}, warn() {}, error() {} }
};

apply({ inject: (_names, callback) => callback(c), get: () => undefined });
await new Promise((resolve) => setTimeout(resolve, 30));

const caller = { agent: { id: 'session-a' } };

function peers() {
  return tools.get('bus_peers').execute({}, caller);
}

test('bus_register creates a peer with reason and audits it', async () => {
  const result = await tools.get('bus_register').execute(
    { sessionId: 'session-d', name: 'D', role: 'tester', reason: 'onboarding' },
    caller
  );
  assert.equal(result.outcome, 'created');
  assert.equal(result.target, 'session-d');
  const list = await peers();
  assert.ok(list.agents.some((agent) => agent.sessionId === 'session-d'));
  const audit = fs.readFileSync(path.join(busDir, 'state', 'registry.jsonl'), 'utf8');
  assert.match(audit, /"target":"session-d"/);
  assert.match(audit, /"reason":"onboarding"/);
});

test('bus_register rejects another session permission fields without force', async () => {
  await assert.rejects(
    tools.get('bus_register').execute({ sessionId: 'session-d', allowAbort: true, reason: 'try' }, caller),
    /requires force:true/
  );
});

test('bus_register accepts forced permission edits and renames with migration', async () => {
  const forced = await tools.get('bus_register').execute(
    { sessionId: 'session-d', allowAbort: true, force: true, reason: 'needed' },
    caller
  );
  assert.equal(forced.outcome, 'updated');
  assert.equal(forced.agent.allowAbort, true);

  const renamed = await tools.get('bus_register').execute(
    { sessionId: 'session-e', originalSessionId: 'session-d', name: 'E', force: true, reason: 'rebirth' },
    caller
  );
  assert.equal(renamed.outcome, 'renamed');
  const list = await peers();
  assert.ok(!list.agents.some((agent) => agent.sessionId === 'session-d'));
  assert.ok(list.agents.some((agent) => agent.sessionId === 'session-e'));
});

test('bus_register edits the caller itself when sessionId is omitted', async () => {
  const result = await tools.get('bus_register').execute({ name: 'A', role: 'self' }, caller);
  assert.equal(result.outcome, 'created');
  assert.equal(result.target, 'session-a');
});

test('queue delivery merges into one block per sender', async () => {
  agents.set('session-b', fakeAgent('session-b', 'idle'));
  const first = await tools.get('bus_deliver').execute({ sessionId: 'session-b', text: 'hello' }, caller);
  assert.equal(first.ok, true);
  assert.equal(first.merged, false);
  assert.equal(first.inboxCount, 1);

  const second = await tools.get('bus_deliver').execute({ sessionId: 'session-b', text: 'world' }, caller);
  assert.equal(second.ok, true);
  assert.equal(second.merged, true);
  const inbox = agents.get('session-b').inbox.nextTurn;
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].content[0].text, /hello/);
  assert.match(inbox[0].content[0].text, /world/);
});

test('steer goes to next-step; abort without allowAbort degrades to queue', async () => {
  const target = agents.get('session-b');
  target.status = 'running';
  const steer = await tools.get('bus_deliver').execute(
    { sessionId: 'session-b', text: 'steer me', mode: 'steer' },
    caller
  );
  assert.equal(steer.mode, 'steer');
  assert.equal(target.inbox.nextStep.length, 1);

  const abort = await tools.get('bus_deliver').execute(
    { sessionId: 'session-b', text: 'stop', mode: 'abort', reason: 'test' },
    caller
  );
  assert.equal(abort.mode, 'queue');
  assert.match(String(abort.note), /abort is disabled/);
});

test('unregistered delivery is recorded but resolves nothing', async () => {
  await assert.rejects(
    tools.get('bus_deliver').execute({ sessionId: 'session-missing', text: 'hi' }, caller),
    /bus_deliver failed/
  );
});

function invokePublic(routePath, options = {}) {
  const { method = 'POST', headers = {}, body, remote = '127.0.0.1' } = options;
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.method = method;
  req.url = routePath;
  req.headers = headers;
  req.socket = { remoteAddress: remote };
  const res = {
    status: 0,
    text: '',
    writeHead(status) {
      this.status = status;
    },
    end(chunk) {
      if (chunk !== undefined) this.text += String(chunk);
    }
  };
  return routes.get(routePath).handler(req, res).then(() => {
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch (_error) {}
    return { status: res.status, text: res.text, json };
  });
}

test('all public routes opt out of DSH web auth while admin fetch stays browser-only', () => {
  const publicPaths = [
    '/api/session-bus/signal',
    '/api/session-bus/deliver',
    '/api/session-bus/agents',
    '/api/session-bus/waiting',
    '/api/session-bus/log',
    '/api/session-bus/admin',
    '/api/session-bus/external/send',
    '/api/session-bus/codex/register',
    '/api/session-bus/codex/unregister',
    '/api/session-bus/codex/peers'
  ];
  for (const routePath of publicPaths) {
    assert.equal(routes.get(routePath)?.auth, 'anonymous', routePath);
  }
  assert.equal(routes.has('/api/session-bus-admin'), false);
});

test('scoped send token reaches external send only; owner routes reject it and no token is rejected', async () => {
  agents.set('session-x', fakeAgent('session-x', 'idle'));
  const noToken = await invokePublic('/api/session-bus/external/send', { body: '{}' });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.json.error, 'bad-send-token');

  const ownerOnSend = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-owner-token' },
    body: JSON.stringify({ sessionId: 'session-x', text: 'nope' })
  });
  assert.equal(ownerOnSend.status, 401);

  const scopedOnOwner = await invokePublic('/api/session-bus/agents', {
    method: 'GET',
    headers: { 'x-bus-token': 'test-send-token' }
  });
  assert.equal(scopedOnOwner.status, 401);
  assert.equal(scopedOnOwner.json.error, 'bad-token');

  const ownerOnOwner = await invokePublic('/api/session-bus/agents', {
    method: 'GET',
    headers: { 'x-bus-token': 'test-owner-token' }
  });
  assert.equal(ownerOnOwner.status, 200);
  assert.equal(ownerOnOwner.json.ok, true);
});

test('external send preserves kind/ref, derives source from the credential and never trusts body.from', async () => {
  agents.set('session-y', fakeAgent('session-y', 'idle'));
  const sent = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({
      sessionId: 'session-y',
      text: 'Codex 接入测试',
      kind: 'handoff',
      ref: 'skyworld-player-controller',
      from: 'owner'
    })
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.ok, true);
  assert.equal(sent.json.kind, 'handoff');
  assert.equal(sent.json.ref, 'skyworld-player-controller');
  const message = agents.get('session-y').inbox.nextTurn[0];
  assert.equal(message.source.kind, 'agent-message');
  assert.equal(message.source.senderSessionId, 'codex');
  assert.ok(message.content[0].text.startsWith('[session-bus | Codex → session-y | external | '));
  assert.match(message.content[0].text, /kind=handoff/);
  assert.match(message.content[0].text, /ref=skyworld-player-controller/);
  assert.match(message.content[0].text, /Codex 接入测试/);
});

test('external send uses queue only, merges repeat senders and rejects hop-exceeded', async () => {
  agents.set('session-z', fakeAgent('session-z', 'idle'));
  const first = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-z', text: 'first' })
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.mode, 'queue');
  const second = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-z', text: 'second' })
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.merged, true);
  assert.equal(agents.get('session-z').inbox.nextTurn.length, 1);

  const tooManyHops = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-z', text: 'loop', hop: 4 })
  });
  assert.equal(tooManyHops.status, 409);
  assert.equal(tooManyHops.json.reason, 'hop-exceeded');
  assert.equal(agents.get('session-z').inbox.nextTurn.length, 1);

  const nonLoopback = await invokePublic('/api/session-bus/external/send', {
    remote: '10.0.0.5',
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-z', text: 'remote' })
  });
  assert.equal(nonLoopback.status, 403);
  assert.equal(nonLoopback.json.error, 'loopback-only');
});

test('owner public deliver route still works unchanged with the owner token', async () => {
  agents.set('session-owner-target', fakeAgent('session-owner-target', 'idle'));
  const sent = await invokePublic('/api/session-bus/deliver', {
    headers: { 'x-bus-token': 'test-owner-token' },
    body: JSON.stringify({ sessionId: 'session-owner-target', text: 'owner hi' })
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.ok, true);
  const message = agents.get('session-owner-target').inbox.nextTurn[0];
  assert.ok(message.content[0].text.startsWith('[session-bus | owner → '));
  assert.equal(message.source.kind, 'webhook');
});

test('Codex peers register idempotently, list with capabilities, and derive thread-scoped senders', async () => {
  const threadId = '11111111-2222-3333-4444-555555555555';
  const peerId = 'codex:' + threadId;
  const register = await invokePublic('/api/session-bus/codex/register', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ threadId, name: 'Codex · T', role: 'test thread' })
  });
  assert.equal(register.status, 200);
  assert.equal(register.json.outcome, 'created');
  assert.equal(register.json.peer.peerId, peerId);
  assert.deepEqual(register.json.peer.capabilities, { queue: true, steer: false, abort: false, ack: false });

  const again = await invokePublic('/api/session-bus/codex/register', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ threadId: threadId.toUpperCase(), name: 'Codex · T2' })
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.outcome, 'updated');
  assert.equal(again.json.peer.name, 'Codex · T2');

  const badUuid = await invokePublic('/api/session-bus/codex/register', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ threadId: 'not-a-uuid' })
  });
  assert.equal(badUuid.status, 400);
  assert.equal(badUuid.json.error, 'invalid-thread-id');

  const noToken = await invokePublic('/api/session-bus/codex/register', {
    body: JSON.stringify({ threadId })
  });
  assert.equal(noToken.status, 401);
  const ownerToken = await invokePublic('/api/session-bus/codex/register', {
    headers: { 'x-bus-send-token': 'test-owner-token' },
    body: JSON.stringify({ threadId })
  });
  assert.equal(ownerToken.status, 401);

  const directory = await invokePublic('/api/session-bus/codex/peers', {
    method: 'GET',
    headers: { 'x-bus-send-token': 'test-send-token' }
  });
  assert.equal(directory.status, 200);
  const listed = directory.json.peers.find((peer) => peer.peerId === peerId);
  assert.equal(listed.adapter, 'codex');
  assert.equal(listed.capabilities.queue, true);
  assert.equal(listed.capabilities.steer, false);

  const toolsList = await peers();
  const codexEntry = toolsList.agents.find((agent) => agent.sessionId === peerId);
  assert.equal(codexEntry.adapter, 'codex');
  assert.equal(codexEntry.pendingMessages, null);
  assert.equal(codexEntry.capabilities.queue, true);
  assert.equal(codexEntry.capabilities.steer, false);

  agents.set('session-thread-target', fakeAgent('session-thread-target', 'idle'));
  const sent = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-thread-target', text: 'from thread', kind: 'decision', ref: 'thread-ref', threadId })
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.fromPeerId, peerId);
  assert.equal(sent.json.fromName, 'Codex · T2');
  const message = agents.get('session-thread-target').inbox.nextTurn[0];
  assert.equal(message.source.senderSessionId, peerId);
  assert.ok(message.content[0].text.startsWith('[session-bus | Codex · T2 → session-thread-target | external | '));
  assert.match(message.content[0].text, /ref=thread-ref \| hop=1\]/);

  const unknownThread = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-thread-target', text: 'x', threadId: '99999999-8888-4777-a666-555555555555' })
  });
  assert.equal(unknownThread.status, 409);
  assert.equal(unknownThread.json.error, 'unknown-codex-peer');

  const codexRecent = await tools.get('bus_recent').execute({ sessionId: peerId }, caller);
  assert.equal(Array.isArray(codexRecent.queued), true);
});

test('bus_deliver to a Codex peer is queue-only and reports adapter failures without waking', async () => {
  const threadId = '22222222-3333-4444-5555-666666666666';
  const peerId = 'codex:' + threadId;
  const register = await invokePublic('/api/session-bus/codex/register', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ threadId, name: 'Codex · Q' })
  });
  assert.equal(register.status, 200);

  // The temp bus has the auto-created default codex-adapter config (disabled), so delivery must
  // hit the adapter gate rather than resolveAgent, and fail with a clear reason.
  await assert.rejects(
    tools.get('bus_deliver').execute({ sessionId: peerId, text: 'hello codex', kind: 'decision', ref: 'q' }, caller),
    /codex-adapter-disabled/
  );
  await assert.rejects(
    tools.get('bus_deliver').execute({ sessionId: peerId, text: 'steer?', mode: 'steer' }, caller),
    /unsupported-mode/
  );

  const unregister = await invokePublic('/api/session-bus/codex/unregister', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ threadId })
  });
  assert.equal(unregister.status, 200);
  assert.equal(unregister.json.outcome, 'removed');
  const after = await peers();
  assert.equal(after.agents.some((agent) => agent.sessionId === peerId), false);

  // Unknown threadId after unregister is rejected instead of silently falling back to the shared codex identity.
  const afterUnregister = await invokePublic('/api/session-bus/external/send', {
    headers: { 'x-bus-send-token': 'test-send-token' },
    body: JSON.stringify({ sessionId: 'session-thread-target', text: 'x', threadId })
  });
  assert.equal(afterUnregister.status, 409);
  assert.equal(afterUnregister.json.error, 'unknown-codex-peer');
});

test('bus_recent surfaces Codex adapter statuses separately from DSH inbox states', async () => {
  const threadId = '33333333-4444-5555-6666-777777777777';
  const peerId = 'codex:' + threadId;
  fs.appendFileSync(
    path.join(busDir, 'state', 'recent.jsonl'),
    JSON.stringify({
      id: 'recent-cx-test',
      at: '2027-01-01T00:00:00+08:00',
      from: 'session-a',
      to: peerId,
      blockId: null,
      kind: 'decision',
      mode: 'queue',
      ref: 'cx',
      summary: 'codex test',
      text: 'codex test',
      adapter: 'codex',
      delivery: 'queued',
      queueId: 'q-123',
      wake: 'not-attempted'
    }) + '\n',
    'utf8'
  );
  const result = await tools.get('bus_recent').execute({ sessionId: peerId }, caller);
  assert.equal(result.queued.length, 1);
  assert.equal(result.queued[0].queueId, 'q-123');
  assert.equal(result.pending.length, 0);
  assert.equal(result.taken.length, 0);
});

test.after(() => {
  for (const dispose of effects) {
    try {
      dispose();
    } catch (_error) {}
  }
  fs.rmSync(busDir, { recursive: true, force: true });
});
