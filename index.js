// dsh-session-bus — Host half.
// P0: storage + matching + guarded delivery + 5 tools + loopback/token HTTP.
// P1: admin API (settings UI backend), 3s signal windows, startup sweep (stale 24h),
//     dynamic limits, optional HMAC + timestamp replay protection.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createCodexAdapter, isValidUuid } from './codex-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// 存储目录优先级：BUS_DIR 环境变量 > ~/.dsh/session-bus。不要把个人路径写死进仓库。
const BUS_DIR = process.env.BUS_DIR || path.join(os.homedir(), '.dsh', 'session-bus');
const INBOX_DIR = path.join(BUS_DIR, 'inbox');
const AGENTS_FILE = path.join(BUS_DIR, 'agents.json');
const WAITING_FILE = path.join(BUS_DIR, 'waiting.json');
const DELIVERIES_FILE = path.join(BUS_DIR, 'deliveries.jsonl');
const RECENT_DIR = path.join(BUS_DIR, 'state');
const RECENT_FILE = path.join(RECENT_DIR, 'recent.jsonl');
const REGISTRY_FILE = path.join(RECENT_DIR, 'registry.jsonl');
const PEERS_FILE = path.join(BUS_DIR, 'peers.json');
const CODEX_CONFIG_FILE = path.join(BUS_DIR, 'codex-adapter.json');
const CODEX_PEER_PREFIX = 'codex:';
const MAX_CODEX_PEERS = 64;
const SETTINGS_FILE = path.join(BUS_DIR, 'settings.json');
const TOKEN_FILE = path.join(here, 'token.txt');
const SEND_TOKEN_FILE = path.join(here, 'send-token.txt');

const BASE = '/api/session-bus';
const EXTERNAL_SEND_PATH = BASE + '/external/send';
const CODEX_REGISTER_PATH = BASE + '/codex/register';
const CODEX_UNREGISTER_PATH = BASE + '/codex/unregister';
const CODEX_PEERS_PATH = BASE + '/codex/peers';
const EXTERNAL_SENDER_ID = 'codex';
const EXTERNAL_SENDER_NAME = 'Codex';
const PUBLIC_PATHS = [BASE + '/signal', BASE + '/deliver', BASE + '/agents', BASE + '/waiting', BASE + '/log', BASE + '/admin', EXTERNAL_SEND_PATH, CODEX_REGISTER_PATH, CODEX_UNREGISTER_PATH, CODEX_PEERS_PATH];
const ADMIN_PATH = '/api/session-bus-admin';
const WINDOW_MS = 3000;
const STALE_TTL_MS = 24 * 60 * 60 * 1000;
const HMAC_SKEW_SECONDS = 300;
const MAX_BODY = 256 * 1024;

const DEFAULT_SETTINGS = {
  maxHop: 3,
  maxPerMinute: 10,
  minIntervalMs: 5000,
  defaultTtlSeconds: 1800,
  hmacEnabled: false,
  hmacSecret: null
};

const recentDeliveries = [];
const unregisteredWarnAt = new Map();
const lastBySession = new Map();
const windows = new Map();
let writeChain = Promise.resolve();
let settingsCache = { mtimeMs: -1, value: null };

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStoreLock(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function ensureStore() {
  mkdirSync(INBOX_DIR, { recursive: true });
  mkdirSync(RECENT_DIR, { recursive: true });
  if (!existsSync(RECENT_FILE)) writeFileSync(RECENT_FILE, '', 'utf8');
  if (!existsSync(AGENTS_FILE)) writeFileSync(AGENTS_FILE, JSON.stringify({ version: 1, agents: [] }, null, 2) + '\n', 'utf8');
  if (!existsSync(REGISTRY_FILE)) writeFileSync(REGISTRY_FILE, '', 'utf8');
  if (!existsSync(PEERS_FILE)) writeFileSync(PEERS_FILE, JSON.stringify({ version: 1, peers: [] }, null, 2) + '\n', 'utf8');
  if (!existsSync(CODEX_CONFIG_FILE)) {
    writeFileSync(CODEX_CONFIG_FILE, JSON.stringify({ enabled: false, binary: '', requiredVersion: '0.180.0-alpha.5.1', timeoutMs: 45000 }, null, 2) + '\n', 'utf8');
  }
  if (!existsSync(WAITING_FILE)) writeFileSync(WAITING_FILE, JSON.stringify({ version: 1, waiting: [] }, null, 2) + '\n', 'utf8');
  if (!existsSync(DELIVERIES_FILE)) writeFileSync(DELIVERIES_FILE, '', 'utf8');
  if (!existsSync(SETTINGS_FILE)) writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, ...DEFAULT_SETTINGS }, null, 2) + '\n', 'utf8');
  // Generate the loopback token on first run so a fresh install works without a manual step.
  try {
    if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(24).toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
    if (!existsSync(SEND_TOKEN_FILE) && !(process.env.BUS_SEND_TOKEN || '').trim()) {
      writeFileSync(SEND_TOKEN_FILE, randomBytes(24).toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  } catch (_error) {}
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch (_error) {
    return fallback;
  }
}

function appendRecent(record) {
  try {
    appendFileSync(RECENT_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (_error) {}
}

function readRecentRecords() {
  try {
    return readFileSync(RECENT_FILE, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (_error) {
          return null;
        }
      })
      .filter((value) => value !== null && typeof value === 'object');
  } catch (_error) {
    return [];
  }
}

function readAgents() {
  const value = readJson(AGENTS_FILE, { version: 1, agents: [] });
  return Array.isArray(value.agents) ? value : { version: 1, agents: [] };
}

function writeAgents(agents) {
  writeFileSync(AGENTS_FILE, JSON.stringify({ version: 1, agents }, null, 2) + '\n', 'utf8');
}

function readPeers() {
  const value = readJson(PEERS_FILE, { version: 1, peers: [] });
  return Array.isArray(value.peers) ? value : { version: 1, peers: [] };
}

function writePeers(peers) {
  writeFileSync(PEERS_FILE, JSON.stringify({ version: 1, peers }, null, 2) + '\n', 'utf8');
}

function findCodexPeer(peers, peerId) {
  return peers.find((peer) => peer && peer.peerId === peerId && peer.adapter === 'codex');
}

function readCodexAdapterConfig() {
  const fallback = { enabled: false, binary: '', requiredVersion: '0.180.0-alpha.5.1', timeoutMs: 45000 };
  const value = readJson(CODEX_CONFIG_FILE, fallback);
  return {
    enabled: value.enabled === true,
    binary: typeof value.binary === 'string' ? value.binary : '',
    requiredVersion: typeof value.requiredVersion === 'string' ? value.requiredVersion : fallback.requiredVersion,
    timeoutMs: Number.isFinite(Number(value.timeoutMs)) ? Math.max(1000, Math.min(120000, Math.trunc(Number(value.timeoutMs)))) : fallback.timeoutMs
  };
}

function codexPeerId(threadId) {
  return CODEX_PEER_PREFIX + String(threadId || '').trim().toLowerCase();
}

function publicCodexPeer(peer) {
  return {
    sessionId: peer.peerId,
    peerId: peer.peerId,
    name: peer.name,
    role: peer.role || '',
    knows: [],
    adapter: 'codex',
    enabled: peer.enabled !== false,
    allowInterrupt: false,
    allowAbort: false,
    capabilities: { queue: true, steer: false, abort: false, ack: false },
    status: 'external'
  };
}

function readWaiting() {
  const value = readJson(WAITING_FILE, { version: 1, waiting: [] });
  return Array.isArray(value.waiting) ? value : { version: 1, waiting: [] };
}

function writeWaiting(value) {
  writeFileSync(WAITING_FILE, JSON.stringify({ version: 1, waiting: value }, null, 2) + '\n', 'utf8');
}

function readSettings() {
  try {
    const stat = statSync(SETTINGS_FILE);
    if (settingsCache.value !== null && settingsCache.mtimeMs === stat.mtimeMs) return settingsCache.value;
    const parsed = readJson(SETTINGS_FILE, {});
    const next = { ...DEFAULT_SETTINGS, ...parsed };
    delete next.version;
    next.maxHop = clampNumber(next.maxHop, 0, 10, DEFAULT_SETTINGS.maxHop);
    next.maxPerMinute = clampNumber(next.maxPerMinute, 1, 120, DEFAULT_SETTINGS.maxPerMinute);
    next.minIntervalMs = clampNumber(next.minIntervalMs, 0, 60000, DEFAULT_SETTINGS.minIntervalMs);
    next.defaultTtlSeconds = clampNumber(next.defaultTtlSeconds, 60, 86400, DEFAULT_SETTINGS.defaultTtlSeconds);
    next.hmacEnabled = next.hmacEnabled === true;
    next.hmacSecret = typeof next.hmacSecret === 'string' && next.hmacSecret !== '' ? next.hmacSecret : null;
    settingsCache = { mtimeMs: stat.mtimeMs, value: next };
    return next;
  } catch (_error) {
    return { ...DEFAULT_SETTINGS };
  }
}

function writeSettings(patch) {
  const current = readSettings();
  const next = { ...current, ...patch };
  next.maxHop = clampNumber(next.maxHop, 0, 10, DEFAULT_SETTINGS.maxHop);
  next.maxPerMinute = clampNumber(next.maxPerMinute, 1, 120, DEFAULT_SETTINGS.maxPerMinute);
  next.minIntervalMs = clampNumber(next.minIntervalMs, 0, 60000, DEFAULT_SETTINGS.minIntervalMs);
  next.defaultTtlSeconds = clampNumber(next.defaultTtlSeconds, 60, 86400, DEFAULT_SETTINGS.defaultTtlSeconds);
  next.hmacEnabled = next.hmacEnabled === true;
  next.hmacSecret = typeof next.hmacSecret === 'string' && next.hmacSecret !== '' ? next.hmacSecret : null;
  writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, ...next }, null, 2) + '\n', 'utf8');
  settingsCache = { mtimeMs: -1, value: null };
  return readSettings();
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.round(numeric)));
}

function appendAudit(entry) {
  if (entry.at === null || entry.at === undefined) entry.at = isoNow(new Date());
  try {
    appendFileSync(DELIVERIES_FILE, JSON.stringify(entry) + '\n', 'utf8');
  } catch (_error) {}
}

function localTime(date) {
  return date.toTimeString().slice(0, 5);
}

function isoNow(date) {
  const d = date || new Date();
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  return (
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + sign + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60)
  );
}

function readToken() {
  const fromEnv = process.env.BUS_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch (_error) {
    return null;
  }
}

function readSendToken() {
  const fromEnv = process.env.BUS_SEND_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  try {
    const value = readFileSync(SEND_TOKEN_FILE, 'utf8').trim();
    return value === '' ? null : value;
  } catch (_error) {
    return null;
  }
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function jsonResponse(value, status) {
  return new Response(JSON.stringify(value), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { code: 'bad-request' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(raw) {
  const text = String(raw || '').trim();
  if (text === '') return {};
  try {
    return JSON.parse(text);
  } catch (_error) {
    throw Object.assign(new Error('body is not JSON'), { code: 'bad-request' });
  }
}

function matches(match, text, from, type) {
  if (match === undefined || match === null) return true;
  if (match.any === true) return true;
  if (match.ownerOnly === true && from !== 'owner') return false;
  if (match.from !== undefined && String(match.from) !== String(from)) return false;
  if (match.type !== undefined && String(match.type) !== String(type)) return false;
  if (Array.isArray(match.textContains) && match.textContains.length > 0) {
    const hit = match.textContains.some((needle) => String(needle) !== '' && text.includes(String(needle)));
    if (!hit) return false;
  }
  if (typeof match.regex === 'string' && match.regex !== '') {
    try {
      if (!new RegExp(match.regex, 'u').test(text)) return false;
    } catch (_error) {
      return false;
    }
  }
  return true;
}

function renderTemplate(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (key in vars ? String(vars[key]) : whole));
}

function findAgent(agents, sessionId) {
  return agents.find((agent) => agent.sessionId === sessionId);
}

// 默认全放开：allowFrom 缺失 / 空数组 / 含 "*" 都放行；只有显式白名单才做匹配。
function allows(from, target) {
  const allow = target && Array.isArray(target.allowFrom) ? target.allowFrom : [];
  if (allow.length === 0 || allow.includes('*')) return true;
  if (from === 'owner') return allow.includes('owner');
  return allow.includes(from);
}

function inboxPathFor(source, date) {
  const day = date.toISOString().slice(0, 10).replace(/-/g, '');
  return path.join(INBOX_DIR, source + '-' + day + '.jsonl');
}

function verifyHmac(req, rawBody, settings, secretOverride) {
  if (settings.hmacEnabled !== true) return { ok: true };
  const timestamp = String(req.headers['x-bus-timestamp'] || '');
  const signature = String(req.headers['x-bus-signature'] || '');
  if (timestamp === '' || signature === '') return { ok: false, reason: 'hmac-missing' };
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > HMAC_SKEW_SECONDS) return { ok: false, reason: 'hmac-stale' };
  const secret = settings.hmacSecret || secretOverride || readToken() || '';
  if (secret === '') return { ok: false, reason: 'hmac-no-secret' };
  const expected = createHmac('sha256', secret).update(timestamp + '\n' + rawBody).digest();
  let provided;
  try {
    provided = Buffer.from(signature, 'hex');
  } catch (_error) {
    return { ok: false, reason: 'hmac-bad-signature' };
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return { ok: false, reason: 'hmac-bad-signature' };
  return { ok: true };
}

export function apply(ctx) {
  ensureStore();
  const codexAdapter = createCodexAdapter();

  const sweepNow = async () => {
    const now = Date.now();
    let archived = new Set();
    try {
      const registry = ctx.get('workspaceRegistry');
      if (registry && Array.isArray(registry.archivedSessionIds)) archived = new Set(registry.archivedSessionIds);
    } catch (_error) {}
    await withStoreLock(() => {
      const current = readWaiting().waiting;
      const next = [];
      for (const item of current) {
        if (Date.parse(item.expiresAt) <= now) {
          appendAudit({ at: null, eventId: null, sessionId: item.sessionId, hop: 0, ok: false, accepted: false, flushed: false, reason: 'ttl-expired', source: item.source || null });
          continue;
        }
        if (item.stale === true) {
          const staleAt = Date.parse(item.staleAt || item.expiresAt);
          if (Number.isFinite(staleAt) && now - staleAt > STALE_TTL_MS) {
            appendAudit({ at: null, eventId: null, sessionId: item.sessionId, hop: 0, ok: false, accepted: false, flushed: false, reason: 'stale-removed', source: item.source || null });
            continue;
          }
        } else if (archived.has(item.sessionId)) {
          item.stale = true;
          item.staleAt = isoNow(new Date());
        }
        next.push(item);
      }
      if (JSON.stringify(next) !== JSON.stringify(current)) writeWaiting(next);
    });
  };

  ctx.inject(['webServer', 'connection', 'tools', 'agents', 'sessions', 'sessionController'], (c) => {
    const controller = c.sessionController;
    const sessions = c.sessions;
    const log = (message) => {
      try {
        c.logger?.info?.('[session-bus] ' + message);
      } catch (_error) {}
    };

    // External processes (the Feishu bridge) discover this Host here: the listen
    // port changes on every restart, so origin.txt is the only stable entry.
    let originTimer = null;
    const originFile = path.join(BUS_DIR, 'origin.txt');
    function publishOrigin(attempt) {
      originTimer = null;
      try {
        const origin = c.webServer.getOrigin();
        if (typeof origin === 'string' && origin.startsWith('http')) {
          writeFileSync(originFile, origin + '\n', 'utf8');
          log('origin published: ' + origin + ' -> ' + originFile);
          return;
        }
      } catch (_error) {}
      if (attempt < 300) {
        originTimer = setTimeout(() => publishOrigin(attempt + 1), 1000);
        try {
          originTimer.unref?.();
        } catch (_error) {}
      }
    }

    async function reserveSlot(sessionId) {
      const settings = readSettings();
      const deadline = Date.now() + 60000;
      for (;;) {
        const now = Date.now();
        while (recentDeliveries.length > 0 && now - recentDeliveries[0] > 60000) recentDeliveries.shift();
        const last = lastBySession.get(sessionId) || 0;
        if (recentDeliveries.length < settings.maxPerMinute && now - last >= settings.minIntervalMs) {
          recentDeliveries.push(now);
          lastBySession.set(sessionId, now);
          return;
        }
        if (Date.now() >= deadline) throw Object.assign(new Error('rate-limited'), { code: 'rate-limited' });
        await delay(Math.max(50, Math.min(250, settings.minIntervalMs - (now - last))));
      }
    }

    const interruptMarks = new Map();
    const STEER_LIMIT_PER_MINUTE = 10;
    const ABORT_LIMIT_PER_MINUTE = 3;

    function reserveInterrupt(kind, sessionId) {
      const key = kind + ':' + sessionId;
      const now = Date.now();
      const fresh = (interruptMarks.get(key) || []).filter((at) => now - at < 60000);
      const limit = kind === 'abort' ? ABORT_LIMIT_PER_MINUTE : STEER_LIMIT_PER_MINUTE;
      if (fresh.length >= limit) {
        interruptMarks.set(key, fresh);
        return false;
      }
      fresh.push(now);
      interruptMarks.set(key, fresh);
      return true;
    }

    const MERGED_MAX_CHARS = 12000;

    function splitEntries(text) {
      if (typeof text !== 'string' || text.trim() === '') return [];
      return text.split(/(?=\[session-bus \| )/).filter((part) => part.trim() !== '');
    }

    function entryParts(raw) {
      const newline = raw.indexOf('\n');
      if (newline < 0) return { header: raw, body: '' };
      return { header: raw.slice(0, newline), body: raw.slice(newline + 1) };
    }

    function refOfHeader(header) {
      const match = / \| ref=([^|\]]+)/.exec(header);
      return match === null ? '' : match[1].trim();
    }

    function stripMarker(body) {
      return body.replace(/^\[(?:旧|最新)\]\s*/, '');
    }

    // 同一 ref 只标最后一条 [最新]，其余 [旧]；无 ref 的原样平铺。
    function renderEntries(entries) {
      const lastByRef = new Map();
      entries.forEach((entry, index) => {
        if (entry.ref !== '') lastByRef.set(entry.ref, index);
      });
      return entries
        .map((entry, index) => {
          const body = stripMarker(entry.body).replace(/\s+$/, '');
          let marked = body;
          if (entry.ref !== '') marked = (lastByRef.get(entry.ref) === index ? '[最新] ' : '[旧] ') + body;
          return entry.header + (marked === '' ? '' : '\n' + marked);
        })
        .join('\n\n');
    }

    function entriesOfText(text) {
      return splitEntries(text).map((raw) => {
        const parts = entryParts(raw);
        return { header: parts.header, body: parts.body, ref: refOfHeader(parts.header) };
      });
    }

    function collectQueueBlocks(agent, from) {
      if (agent === undefined || agent === null || agent.inbox === undefined) return [];
      const blocks = [];
      for (const list of [agent.inbox.nextTurn, agent.inbox.nextStep]) {
        for (const message of list) {
          const source = message.source;
          const body = String(message.content && message.content[0] && message.content[0].text ? message.content[0].text : '');
          if (
            source &&
            source.kind === 'agent-message' &&
            source.form === 'relay' &&
            source.senderSessionId === from &&
            body.includes('| kind=') &&
            !body.includes('[steer]') &&
            !body.includes('[abort]')
          ) {
            blocks.push(message);
          }
        }
      }
      return blocks;
    }

    function pendingBlockOf(agent, from) {
      if (agent === undefined || agent === null || agent.inbox === undefined) return null;
      const all = [...agent.inbox.nextTurn, ...agent.inbox.nextStep];
      let found = null;
      for (const message of all) {
        const source = message.source;
        if (source && source.kind === 'agent-message' && source.form === 'relay' && source.senderSessionId === from) {
          const body = String(message.content && message.content[0] && message.content[0].text ? message.content[0].text : '');
          // 只并普通 queue 块；[steer]/[abort] 是有方向的独立消息，不能再被后一条覆盖。
          if (body.includes('[session-bus |') && body.includes('| kind=') && !body.includes('[steer]') && !body.includes('[abort]')) {
            found = message;
          }
        }
      }
      return found;
    }

    function inboxCountOf(agent) {
      if (agent === undefined || agent === null || agent.inbox === undefined) return null;
      return agent.inbox.nextTurn.length + agent.inbox.nextStep.length;
    }

    async function deliverToCodexPeer(options, entry, peer, settings) {
      entry.adapter = 'codex';
      entry.delivery = null;
      const requestedMode = options.mode === 'steer' || options.mode === 'abort' ? options.mode : 'queue';
      if (peer.enabled === false) {
        entry.reason = 'peer-disabled';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      if (requestedMode !== 'queue') {
        entry.reason = 'unsupported-mode';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      if (!allows(options.from, peer)) {
        entry.reason = 'permission-denied';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      try {
        await reserveSlot(options.sessionId);
      } catch (error) {
        entry.reason = (error && error.code) || 'rate-limited';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      const config = readCodexAdapterConfig();
      if (!config.enabled) {
        entry.reason = 'codex-adapter-disabled';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      if (config.binary === '') {
        entry.reason = 'codex-adapter-unavailable';
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
      try {
        const running = await codexAdapter.isRunning();
        if (!running) {
          entry.reason = 'codex-not-running';
          entry.delivery = 'failed';
          appendAudit(entry);
          return entry;
        }
        const version = await codexAdapter.checkVersion(config.binary, config.requiredVersion);
        if (!version.ok) {
          entry.reason = version.reason || 'codex-version-mismatch';
          entry.delivery = 'failed';
          if (version.detail) entry.note = version.detail;
          appendAudit(entry);
          return entry;
        }
        const threadId = peer.adapterRef && typeof peer.adapterRef.threadId === 'string' ? peer.adapterRef.threadId : '';
        const result = await codexAdapter.queue({
          binary: config.binary,
          threadId,
          message: options.text,
          timeoutMs: config.timeoutMs
        });
        entry.mode = 'queue';
        entry.adapter = 'codex';
        entry.delivery = result.status;
        if (result.queueId) entry.queueId = result.queueId;
        if (result.wake) entry.wake = result.wake;
        if (result.warning) entry.warning = result.warning;
        if (result.status === 'queued') {
          entry.ok = true;
          entry.accepted = true;
          entry.flushed = false;
          entry.agentStatus = 'external';
          entry.inboxCount = null;
          if (result.warning) entry.note = 'queued-with-resume-warning';
        } else if (result.status === 'deliveryUnknown') {
          entry.ok = false;
          entry.accepted = false;
          entry.deliveryUnknown = true;
          entry.reason = result.reason || 'codex-queue-unknown';
          if (result.detail) entry.note = result.detail;
        } else {
          entry.ok = false;
          entry.accepted = false;
          entry.reason = result.reason || 'codex-queue-failed';
          if (result.detail) entry.note = result.detail;
        }
        try {
          appendRecent({
            id: 'recent-' + randomUUID(),
            at: isoNow(new Date()),
            from: String(options.from || 'owner'),
            to: options.sessionId,
            turn: Number.isFinite(Number(options.turn)) ? Number(options.turn) : null,
            toolCallId: typeof options.toolCallId === 'string' ? options.toolCallId : null,
            blockId: null,
            kind: entry.kind,
            mode: 'queue',
            ref: typeof options.ref === 'string' ? options.ref : '',
            summary: String(options.text || '').replace(/\s+/g, ' ').slice(0, 220),
            text: String(options.text || '').slice(0, 4000),
            adapter: 'codex',
            delivery: result.status,
            queueId: result.queueId || null,
            wake: result.wake || 'not-attempted'
          });
        } catch (_error) {}
        appendAudit(entry);
        return entry;
      } catch (error) {
        entry.reason = 'codex-adapter-error: ' + String((error && error.message) || error);
        entry.delivery = 'failed';
        appendAudit(entry);
        return entry;
      }
    }

    async function deliverOnce(options) {
      const settings = readSettings();
      const entry = {
        at: null,
        eventId: options.eventId || null,
        sessionId: options.sessionId,
        hop: options.hop,
        ok: false,
        accepted: false,
        flushed: false,
        reason: null,
        source: options.source || null,
        renderSource: options.from === 'owner' ? 'webhook' : 'agent-message',
        mode: options.mode === 'steer' || options.mode === 'abort' ? options.mode : 'queue',
        unregistered: false,
        kind: ['decision', 'blocker', 'handoff', 'notice'].includes(options.kind) ? options.kind : 'notice',
        ref: typeof options.ref === 'string' ? options.ref : '',
        agentStatus: null,
        inboxCount: null,
        merged: false,
        note: null
      };
      if (options.hop > settings.maxHop) {
        entry.reason = 'hop-exceeded';
        appendAudit(entry);
        return entry;
      }
      const codexPeer = findCodexPeer(readPeers().peers, options.sessionId);
      if (codexPeer !== undefined) {
        return await deliverToCodexPeer(options, entry, codexPeer, settings);
      }
      const agents = readAgents().agents;
      const target = findAgent(agents, options.sessionId);
      // 未注册的 sessionId 不拒绝（新生会话还没登记时最需要投递），但留痕：
      // 审计条目打 unregistered:true，bus 日志按目标 5 分钟去重记一条 warning。
      if (target === undefined) {
        entry.unregistered = true;
        const now = Date.now();
        const lastWarn = unregisteredWarnAt.get(options.sessionId) || 0;
        if (now - lastWarn > 5 * 60 * 1000) {
          unregisteredWarnAt.set(options.sessionId, now);
          log('warning: delivery to unregistered sessionId ' + String(options.sessionId) + ' (from ' + String(options.from) + ')');
        }
      }
      if (!allows(options.from, target)) {
        entry.reason = 'permission-denied';
        appendAudit(entry);
        return entry;
      }
      try {
        await reserveSlot(options.sessionId);
      } catch (error) {
        entry.reason = (error && error.code) || 'rate-limited';
        appendAudit(entry);
        return entry;
      }
      try {
        const found = await controller.resolveAgent(options.sessionId);
        if (found && found.error) throw Object.assign(new Error(found.error.message || 'resolve failed'), { code: found.error.code || 'resolve-failed' });
        const agent = found && found.agent;
        if (!agent) throw Object.assign(new Error('agent unavailable'), { code: 'resolve-failed' });
        // 会话→会话用 relay（客户端渲染成「来自会话 X」的上下文行）；
        // 外部/owner 事件用 webhook notice（客户端渲染成带摘要的注入行）。
        const relaySource = options.from !== 'owner';
        const source = relaySource
          ? { kind: 'agent-message', form: 'relay', senderSessionId: options.from }
          : {
              kind: 'webhook',
              form: 'notice',
              provider: 'session-bus',
              source: String(options.source || 'owner'),
              deliveryId: String(options.eventId || randomUUID()),
              ruleId: 'session-bus',
              summary: options.text.replace(/\s+/g, ' ').slice(0, 120)
            };
        const requestedMode = options.mode === 'steer' || options.mode === 'abort' ? options.mode : 'queue';
        const reasonText = typeof options.reason === 'string' ? options.reason.trim() : '';
        const resumeText = typeof options.resumeHint === 'string' ? options.resumeHint.trim() : '';
        let effectiveMode = requestedMode;
        let note = null;
        if (requestedMode !== 'queue') {
          entry.agentStatus = agent.status;
          const allowSteer = !(target && target.allowInterrupt === false);
          const allowAbort = !!(target && target.allowAbort === true);
          if (requestedMode === 'abort' && reasonText === '') {
            effectiveMode = 'queue';
            note = 'abort requires reason; delivered as queue.';
          } else if (requestedMode === 'abort' && !allowAbort) {
            effectiveMode = 'queue';
            note = 'abort is disabled for this session; delivered as queue.';
          } else if (requestedMode === 'steer' && !allowSteer) {
            effectiveMode = 'queue';
            note = 'steer is disabled for this session; delivered as queue.';
          } else if (agent.status !== 'running') {
            effectiveMode = 'queue';
            note = 'target is idle; delivered as queue.';
          } else if (!reserveInterrupt(requestedMode, options.sessionId)) {
            effectiveMode = 'queue';
            note = requestedMode + ' rate limit reached; delivered as queue.';
          }
        }
        let text = options.text;
        let packed = 0;
        if (effectiveMode === 'steer') {
          const blocks = collectQueueBlocks(agent, options.from);
          if (blocks.length > 0) {
            const sections = blocks.map((block) => String(block.content && block.content[0] && block.content[0].text ? block.content[0].text : '')).filter((value) => value !== '');
            const combined = text + '\n\n【以下 ' + sections.length + ' 条为积压消息，一并处理】\n' + sections.join('\n\n') + '\n\n【以上积压已从队列移除】';
            if (combined.length <= MERGED_MAX_CHARS) {
              for (const block of blocks) agent.inbox.remove(block.id);
              text = combined;
              packed = sections.length;
            } else {
              text += '\n\n【积压共 ' + sections.length + ' 条，超过长度上限未打包，仍留在队列】';
            }
          }
        }
        if (effectiveMode === 'steer') {
          text += '\n[steer] 这条消息插在对方下一个步骤边界：当前步骤的工作可能白做，但不会丢失。';
          if (reasonText !== '') text += ' 理由：' + reasonText;
          if (resumeText !== '') text += ' 建议继续：' + resumeText;
        } else if (effectiveMode === 'abort') {
          text += '\n[abort] 已硬中止对方当前活动：工具副作用不会回滚，也没有恢复钩子。';
          text += ' 理由：' + reasonText;
          if (resumeText !== '') text += ' 建议继续：' + resumeText;
        }
        if (note !== null) text += '\n[bus] ' + note;
        const message = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source
        };
        let deliveredBlockId = message.id;
        if (effectiveMode === 'steer') agent.steer(message);
        else if (effectiveMode === 'abort') {
          agent.cancel({ kind: 'user' }, { keepInbox: true });
          agent.followup(message);
        } else {
          // 合并投递：同一发送方已有待处理块时并进去，队列永远最多一块。
          const block = pendingBlockOf(agent, options.from);
          const newEntries = entriesOfText(text);
          if (block !== null && newEntries.length > 0) {
            const mergedText = String(block.content && block.content[0] && block.content[0].text ? block.content[0].text : '');
            const allEntries = entriesOfText(mergedText).concat(newEntries);
            const rendered = renderEntries(allEntries);
            if (rendered.length <= MERGED_MAX_CHARS) {
              const replacement = {
                id: block.id,
                role: 'user',
                content: [{ type: 'text', text: rendered }],
                source: block.source
              };
              agent.inbox.replace(block.id, replacement);
              deliveredBlockId = block.id;
              entry.merged = true;
            } else agent.followup(message);
          } else {
            const rendered = renderEntries(newEntries);
            const single = { id: message.id, role: 'user', content: [{ type: 'text', text: rendered === '' ? text : rendered }], source };
            agent.followup(single);
          }
        }
        entry.mode = effectiveMode;
        entry.note = note;
        entry.packed = packed;
        entry.inboxCount = inboxCountOf(agent);
        entry.agentStatus = agent.status;
        entry.accepted = true;
        entry.flushed = (await sessions.flush(agent.session)) === true;
        entry.ok = entry.flushed === true;
        if (!entry.ok) entry.reason = 'flush-failed';
        appendRecent({
          id: 'recent-' + randomUUID(),
          at: isoNow(new Date()),
          from: String(options.from || 'owner'),
          to: options.sessionId,
          turn: Number.isFinite(Number(options.turn)) ? Number(options.turn) : null,
          toolCallId: typeof options.toolCallId === 'string' ? options.toolCallId : null,
          blockId: deliveredBlockId,
          kind: entry.kind,
          mode: effectiveMode,
          ref: typeof options.ref === 'string' ? options.ref : '',
          summary: String(options.text || '').replace(/\s+/g, ' ').slice(0, 220),
          text: String(options.text || '').slice(0, 4000)
        });
      } catch (error) {
        entry.reason = (error && error.code) || 'prompt-failed';
        if (entry.reason === 'prompt-failed') entry.reason = 'prompt-failed: ' + String((error && error.message) || error);
      }
      appendAudit(entry);
      return entry;
    }

    // ---- 3s signal windows: one window = one event with refs ----
    async function finalizeWindow(window) {
      windows.delete(window.key);
      const observations = window.observations.slice();
      if (observations.length === 0) return;
      const first = observations[0];
      const eventId = 'evt-' + randomUUID();
      const refs = observations.map((obs) => obs.observationId);
      const text = observations.map((obs) => obs.text).filter((value) => value !== '').join('\n');
      const type = observations.every((obs) => obs.type === first.type) ? first.type : 'message';
      const from = observations.every((obs) => obs.from === first.from) ? first.from : first.from;
      const settings = readSettings();
      const vars = {
        count: observations.length,
        inboxPath: first.inboxPath,
        source: first.source,
        sender: from,
        firstText: text.slice(0, 50),
        digest: text.slice(0, 120),
        time: localTime(new Date()),
        eventId,
        refs: refs.join(',')
      };
      const agents = readAgents().agents;
      const waiting = readWaiting().waiting;
      // 同一 event 对同一 sessionId 最多投递一次：
      // 等待项优先于长期订阅；同类规则按创建时间早的优先。
      const waitingMatches = [];
      for (const item of waiting) {
        if (item.sessionId === undefined || item.stale === true) continue;
        if (item.source !== undefined && String(item.source) !== String(first.source)) continue;
        if (!matches(item.match, text, from, type)) continue;
        const owner = findAgent(agents, item.sessionId);
        waitingMatches.push({
          sessionId: item.sessionId,
          name: (owner && owner.name) || item.sessionId,
          template: '你在等的 {source} 事件到了（{count} 条），见 {inboxPath}。',
          waitingId: item.id || null,
          createdAt: item.createdAt || ''
        });
      }
      waitingMatches.sort((left, right) => {
        const a = Date.parse(left.createdAt);
        const b = Date.parse(right.createdAt);
        if (!Number.isFinite(a) && !Number.isFinite(b)) return 0;
        if (!Number.isFinite(a)) return 1;
        if (!Number.isFinite(b)) return -1;
        return a - b;
      });
      const bySession = new Map();
      for (const entry of waitingMatches) {
        if (!bySession.has(entry.sessionId)) bySession.set(entry.sessionId, entry);
      }
      for (const agent of agents) {
        if (agent.enabled === false) continue;
        const subs = Array.isArray(agent.subscriptions) ? agent.subscriptions : [];
        for (const sub of subs) {
          if (bySession.has(agent.sessionId)) continue;
          if (!matches(sub.match, text, from, type)) continue;
          bySession.set(agent.sessionId, {
            sessionId: agent.sessionId,
            name: agent.name || agent.sessionId,
            template: sub.template || '来源 {source} 有 {count} 条新观察，见 {inboxPath}。',
            waitingId: null
          });
        }
      }
      const plan = Array.from(bySession.values());
      const results = [];
      for (const target of plan) {
        const header = '[session-bus | ' + first.source + ' → ' + target.name + ' | ' + type + ' | ' + localTime(new Date()) + ']';
        const entry = await deliverOnce({
          eventId,
          sessionId: target.sessionId,
          from,
          source: first.source,
          hop: 0,
          text: header + '\n' + renderTemplate(target.template, vars)
        });
        results.push(entry);
        if (entry.ok && target.waitingId !== null) {
          await withStoreLock(() => writeWaiting(readWaiting().waiting.filter((item) => item.id !== target.waitingId)));
        }
      }
      log('window ' + eventId + ' closed: ' + String(observations.length) + ' observation(s), ' + String(results.filter((r) => r.ok).length) + ' delivery(ies)');
      void settings;
    }

    function receiveObservation(observation) {
      const key = String(observation.source) + '|' + String(observation.from);
      let window = windows.get(key);
      if (!window) {
        window = { key, observations: [], closesAt: Date.now() + WINDOW_MS, timer: null };
        windows.set(key, window);
      }
      window.observations.push(observation);
      if (window.timer === null) {
        window.timer = setTimeout(() => {
          finalizeWindow(window).catch((error) => log('window failed: ' + String((error && error.message) || error)));
        }, WINDOW_MS);
        try {
          window.timer.unref?.();
        } catch (_error) {}
      }
      return window;
    }

    // ---- admin operations shared by the browser admin API and the token API ----
    function adminListAgents() {
      const agents = readAgents().agents;
      const waiting = readWaiting().waiting;
      return agents.map((agent) => ({
        ...agent,
        memoryPool: typeof agent.memoryPool === 'string' ? agent.memoryPool : '',
        memoryPoolExists: (() => {
          const pool = typeof agent.memoryPool === 'string' ? agent.memoryPool : '';
          if (pool === '') return null;
          try {
            return existsSync(pool);
          } catch (_error) {
            return false;
          }
        })(),
        pendingWaits: waiting.filter((item) => item.sessionId === agent.sessionId).length,
        pendingMessages: livePendingMessages(agent.sessionId)
      }));
    }

    function livePendingMessages(sessionId) {
      try {
        const live = c.agents.get(sessionId);
        if (live === undefined || live === null) return 0;
        return live.inbox.nextTurn.length + live.inbox.nextStep.length;
      } catch (_error) {
        return 0;
      }
    }

    function liveAgentStatus(sessionId) {
      try {
        const live = c.agents.get(sessionId);
        return live !== undefined && live !== null ? live.status : 'idle';
      } catch (_error) {
        return 'unknown';
      }
    }

    function normalizeAgent(input) {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      if (sessionId === '') throw Object.assign(new Error('sessionId required'), { code: 'bad-request' });
      const agent = {
        sessionId,
        name: typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : sessionId,
        role: typeof input.role === 'string' ? input.role : '',
        knows: Array.isArray(input.knows) ? input.knows.map(String).filter(Boolean) : [],
        allowFrom: Array.isArray(input.allowFrom) ? input.allowFrom.map(String).filter(Boolean) : ['owner'],
        allowInterrupt: input.allowInterrupt !== false,
        allowAbort: input.allowAbort === true,
        memoryPool: typeof input.memoryPool === 'string' ? input.memoryPool.trim() : '',
        enabled: input.enabled !== false,
        subscriptions: Array.isArray(input.subscriptions) ? input.subscriptions : [],
        updatedAt: isoNow(new Date())
      };
      return agent;
    }

    async function adminAction(action, payload) {
      if (action === 'listReceived') {
        const to = String(payload && payload.to ? payload.to : '').trim();
        const turnValue = payload && payload.turn !== undefined && payload.turn !== null ? Number(payload.turn) : null;
        const turn = Number.isFinite(turnValue) ? turnValue : null;
        const agents = readAgents().agents;
        const nameOf = (id) => {
          const found = findAgent(agents, id);
          return (found && found.name) || id;
        };
        const entries = readRecentRecords()
          .filter((record) => record.to === to && record.mode === 'steer' && (turn === null || record.turn === turn))
          .slice(-20)
          .map((record) => ({
            at: record.at,
            turn: record.turn === undefined ? null : record.turn,
            from: record.from,
            fromName: nameOf(record.from),
            kind: record.kind || 'notice',
            text: record.text || record.summary || ''
          }));
        return { entries };
      }
      if (action === 'listSteering') {
        const sessionId = String(payload && payload.sessionId ? payload.sessionId : '').trim();
        let live = null;
        try {
          live = sessionId === '' ? null : c.agents.get(sessionId) || null;
        } catch (_error) {
          live = null;
        }
        const agents = readAgents().agents;
        const nameOf = (id) => {
          const found = findAgent(agents, id);
          return (found && found.name) || id;
        };
        const pending = live === null
          ? []
          : live.inbox.nextStep
              .filter((message) => message && message.source && message.source.kind === 'agent-message')
              .map((message) => {
                const first = Array.isArray(message.content) ? message.content[0] : null;
                return {
                  status: 'pending',
                  id: message.id,
                  senderSessionId: message.source.senderSessionId,
                  senderName: nameOf(message.source.senderSessionId),
                  text: first && first.type === 'text' ? first.text : ''
                };
              });
        const pendingIds = new Set(pending.map((item) => item.id));
        const now = Date.now();
        const recent = readRecentRecords()
          .filter((record) => record.to === sessionId && record.mode === 'steer' && !pendingIds.has(record.blockId))
          .filter((record) => {
            const at = Date.parse(record.at || '');
            return Number.isFinite(at) && now - at <= 120 * 1000;
          })
          .map((record) => ({
            status: 'recent',
            id: record.id,
            senderSessionId: record.from,
            senderName: nameOf(record.from),
            text: record.text || record.summary || '',
            at: record.at,
            kind: record.kind || 'notice'
          }));
        return { status: live === null ? 'unknown' : 'live', entries: pending.concat(recent) };
      }
      if (action === 'listRecent') {
        const from = String(payload && payload.from ? payload.from : '').trim();
        const turnValue = payload && payload.turn !== undefined && payload.turn !== null ? Number(payload.turn) : null;
        const turn = Number.isFinite(turnValue) ? turnValue : null;
        const requested = Number(payload && payload.limit);
        const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.trunc(requested))) : 20;
        const agents = readAgents().agents;
        const rows = readRecentRecords()
          .filter((record) => (from === '' || record.from === from) && (turn === null || record.turn === turn))
          .slice(-limit)
          .map((record) => {
            const target = findAgent(agents, record.to);
            return {
              at: record.at,
              turn: record.turn === undefined ? null : record.turn,
              to: record.to,
              toName: (target && target.name) || record.to,
              kind: record.kind || 'notice',
              mode: record.mode || 'queue',
              ref: record.ref || '',
              summary: record.summary || '',
              text: record.text || record.summary || ''
            };
          });
        return { entries: rows };
      }
      if (action === 'listAgents') return { agents: adminListAgents() };
      if (action === 'listWaiting') return { waiting: readWaiting().waiting };
      if (action === 'listSettings') return { settings: readSettings() };
      if (action === 'listLog') {
        const limit = Math.max(1, Math.min(200, Number(payload && payload.limit) || 50));
        let lines = [];
        try {
          lines = readFileSync(DELIVERIES_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-limit);
        } catch (_error) {}
        return { entries: lines.map((line) => { try { return JSON.parse(line); } catch (_error) { return { raw: line }; } }) };
      }
      if (action === 'saveAgent') {
        const rawAgent = payload && payload.agent ? payload.agent : payload || {};
        const agent = normalizeAgent(rawAgent);
        const originalSessionId = String(payload && payload.originalSessionId ? payload.originalSessionId : rawAgent.originalSessionId || '').trim();
        await withStoreLock(() => {
          const agents = readAgents().agents;
          if (originalSessionId !== '') {
            const index = agents.findIndex((candidate) => candidate.sessionId === originalSessionId);
            if (index < 0) throw Object.assign(new Error('original sessionId not found: ' + originalSessionId), { code: 'not-found' });
            if (agents.some((candidate, candidateIndex) => candidateIndex !== index && candidate.sessionId === agent.sessionId)) {
              throw Object.assign(new Error('sessionId already exists: ' + agent.sessionId), { code: 'conflict' });
            }
            agents[index] = { ...agents[index], ...agent, sessionId: agent.sessionId };
            // 老 sessionId 的等待项跟着迁移，避免变成孤儿。
            writeWaiting(readWaiting().waiting.map((item) => (item.sessionId === originalSessionId ? { ...item, sessionId: agent.sessionId } : item)));
          } else {
            const index = agents.findIndex((candidate) => candidate.sessionId === agent.sessionId);
            if (index >= 0) agents[index] = { ...agents[index], ...agent };
            else agents.push(agent);
          }
          writeAgents(agents);
        });
        return { agent, agents: adminListAgents() };
      }
      if (action === 'deleteAgent') {
        const sessionId = String(payload && payload.sessionId ? payload.sessionId : '').trim();
        if (sessionId === '') throw Object.assign(new Error('sessionId required'), { code: 'bad-request' });
        await withStoreLock(() => {
          writeAgents(readAgents().agents.filter((agent) => agent.sessionId !== sessionId));
          writeWaiting(readWaiting().waiting.filter((item) => item.sessionId !== sessionId));
        });
        return { deleted: sessionId, agents: adminListAgents() };
      }
      if (action === 'toggleAgent') {
        const sessionId = String(payload && payload.sessionId ? payload.sessionId : '').trim();
        const enabled = payload && payload.enabled === true;
        await withStoreLock(() => {
          const agents = readAgents().agents;
          const agent = agents.find((candidate) => candidate.sessionId === sessionId);
          if (agent) agent.enabled = enabled;
          writeAgents(agents);
        });
        return { agents: adminListAgents() };
      }
      if (action === 'removeWaiting') {
        const id = String(payload && payload.id ? payload.id : '').trim();
        await withStoreLock(() => writeWaiting(readWaiting().waiting.filter((item) => item.id !== id)));
        return { removed: id, waiting: readWaiting().waiting };
      }
      if (action === 'saveSettings') {
        const settings = writeSettings(payload && payload.settings ? payload.settings : {});
        return { settings };
      }
      if (action === 'flushWindows') {
        for (const window of Array.from(windows.values())) {
          if (window.timer !== null) clearTimeout(window.timer);
          window.timer = null;
          await finalizeWindow(window);
        }
        return { flushed: true };
      }
      if (action === 'sweep') {
        await sweepNow();
        return { waiting: readWaiting().waiting };
      }
      throw Object.assign(new Error('unknown action: ' + String(action)), { code: 'bad-request' });
    }

    const codexRegisterTimes = [];
    async function codexPeerHandler(req, res, route) {
      const expected = readSendToken();
      if (expected === null) {
        sendJson(res, 500, { ok: false, error: 'send-token-not-configured' });
        return;
      }
      if (String(req.headers['x-bus-send-token'] ?? '') !== expected) {
        sendJson(res, 401, { ok: false, error: 'bad-send-token' });
        return;
      }
      try {
        if (route === CODEX_PEERS_PATH) {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
            return;
          }
          const agents = adminListAgents().map((agent) => ({
            peerId: agent.sessionId,
            sessionId: agent.sessionId,
            name: agent.name,
            role: agent.role || '',
            knows: agent.knows || [],
            adapter: 'dsh',
            capabilities: { queue: true, steer: agent.allowInterrupt !== false, abort: agent.allowAbort === true },
            status: String(liveAgentStatus(agent.sessionId) || 'unknown')
          }));
          const peers = readPeers().peers.filter((peer) => peer && peer.adapter === 'codex').map((peer) => {
            const pub = publicCodexPeer(peer);
            return { peerId: pub.peerId, sessionId: pub.sessionId, name: pub.name, role: pub.role, knows: pub.knows, adapter: 'codex', capabilities: pub.capabilities, status: pub.status, enabled: pub.enabled };
          });
          sendJson(res, 200, { ok: true, peers: agents.concat(peers) });
          return;
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
          return;
        }
        const rawBody = await readRawBody(req);
        const settings = readSettings();
        const hmac = verifyHmac(req, rawBody, settings, expected);
        if (!hmac.ok) {
          sendJson(res, 401, { ok: false, error: hmac.reason });
          return;
        }
        const payload = parseJson(rawBody);
        const threadRaw = typeof (payload && payload.threadId) === 'string' ? payload.threadId.trim() : '';
        if (!isValidUuid(threadRaw)) {
          sendJson(res, 400, { ok: false, error: 'invalid-thread-id' });
          return;
        }
        const threadId = threadRaw.toLowerCase();
        const peerId = codexPeerId(threadId);
        if (route === CODEX_REGISTER_PATH) {
          const nowMs = Date.now();
          while (codexRegisterTimes.length > 0 && nowMs - codexRegisterTimes[0] > 60000) codexRegisterTimes.shift();
          if (codexRegisterTimes.length >= 30) {
            sendJson(res, 429, { ok: false, error: 'register-rate-limited' });
            return;
          }
          codexRegisterTimes.push(nowMs);
          let outcome = 'updated';
          await withStoreLock(() => {
            const peers = readPeers().peers;
            const existing = findCodexPeer(peers, peerId);
            const name = typeof payload.name === 'string' && payload.name.trim() !== ''
              ? payload.name.replace(/\s+/g, ' ').trim().slice(0, 80)
              : existing && existing.name ? existing.name : 'Codex · ' + threadId.slice(0, 8);
            const role = typeof payload.role === 'string' ? payload.role.trim().slice(0, 300) : existing && existing.role ? existing.role : '';
            if (existing) {
              Object.assign(existing, {
                adapter: 'codex',
                adapterRef: { threadId },
                name,
                role,
                enabled: existing.enabled !== false,
                capabilities: { queue: true, steer: false, abort: false, ack: false },
                updatedAt: isoNow(new Date())
              });
              outcome = 'updated';
            } else {
              const count = peers.filter((peer) => peer && peer.adapter === 'codex').length;
              if (count >= MAX_CODEX_PEERS) throw Object.assign(new Error('too many codex peers'), { code: 'peer-limit' });
              peers.push({
                peerId,
                adapter: 'codex',
                adapterRef: { threadId },
                name,
                role,
                enabled: true,
                capabilities: { queue: true, steer: false, abort: false, ack: false },
                createdAt: isoNow(new Date()),
                updatedAt: isoNow(new Date())
              });
              outcome = 'created';
            }
            writePeers(peers);
            try {
              appendFileSync(REGISTRY_FILE, JSON.stringify({ at: isoNow(new Date()), by: 'codex', target: peerId, outcome, fields: ['name', 'role'], reason: null, force: false }) + '\n', 'utf8');
            } catch (_error) {}
          });
          sendJson(res, 200, { ok: true, outcome, peer: publicCodexPeer(findCodexPeer(readPeers().peers, peerId)) });
          return;
        }
        // unregister
        let outcome = 'not-found';
        await withStoreLock(() => {
          const before = readPeers().peers;
          const after = before.filter((peer) => peer && peer.peerId !== peerId);
          if (after.length !== before.length) outcome = 'removed';
          writePeers(after);
          try {
            appendFileSync(REGISTRY_FILE, JSON.stringify({ at: isoNow(new Date()), by: 'codex', target: peerId, outcome, fields: [], reason: null, force: false }) + '\n', 'utf8');
          } catch (_error) {}
        });
        sendJson(res, 200, { ok: true, outcome, peerId });
      } catch (error) {
        const status = error && error.code === 'peer-limit' ? 409 : 400;
        sendJson(res, status, { ok: false, error: String((error && error.message) || error), code: (error && error.code) || null });
      }
    }

    // Codex 单向发送（scoped send token；不是 owner/admin token）
    async function externalSendHandler(req, res) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      const expected = readSendToken();
      if (expected === null) {
        sendJson(res, 500, { ok: false, error: 'send-token-not-configured' });
        return;
      }
      if (String(req.headers['x-bus-send-token'] ?? '') !== expected) {
        sendJson(res, 401, { ok: false, error: 'bad-send-token' });
        return;
      }
      try {
        const rawBody = await readRawBody(req);
        const settings = readSettings();
        const hmac = verifyHmac(req, rawBody, settings, expected);
        if (!hmac.ok) {
          sendJson(res, 401, { ok: false, error: hmac.reason });
          return;
        }
        const payload = parseJson(rawBody);
        const sessionId = String((payload && payload.sessionId) || '').trim();
        const text = typeof (payload && payload.text) === 'string' ? payload.text.trim() : '';
        if (sessionId === '' || text === '') {
          sendJson(res, 400, { ok: false, error: 'sessionId-and-text-required' });
          return;
        }
        const kindRaw = typeof payload.kind === 'string' ? payload.kind : 'notice';
        const kind = ['decision', 'blocker', 'handoff', 'notice'].includes(kindRaw) ? kindRaw : 'notice';
        const ref = typeof payload.ref === 'string' ? payload.ref.replace(/[|\]\n]/g, ' ').trim().slice(0, 120) : '';
        let hop = 1;
        if (payload.hop !== undefined && payload.hop !== null) {
          const numeric = Number(payload.hop);
          if (!Number.isFinite(numeric) || numeric < 0) {
            sendJson(res, 400, { ok: false, error: 'bad-hop' });
            return;
          }
          hop = Math.trunc(numeric);
        }
        const agents = readAgents().agents;
        const target = findAgent(agents, sessionId);
        const targetName = (target && target.name) || sessionId;
        let fromId = EXTERNAL_SENDER_ID;
        let fromName = EXTERNAL_SENDER_NAME;
        if (payload.threadId !== undefined && payload.threadId !== null) {
          const threadRaw = typeof payload.threadId === 'string' ? payload.threadId.trim() : '';
          if (!isValidUuid(threadRaw)) {
            sendJson(res, 400, { ok: false, error: 'invalid-thread-id' });
            return;
          }
          const peer = findCodexPeer(readPeers().peers, codexPeerId(threadRaw));
          if (!peer) {
            sendJson(res, 409, { ok: false, error: 'unknown-codex-peer' });
            return;
          }
          if (peer.enabled === false) {
            sendJson(res, 409, { ok: false, error: 'codex-peer-disabled' });
            return;
          }
          fromId = peer.peerId;
          fromName = peer.name;
        }
        const header = '[session-bus | ' + fromName + ' → ' + targetName + ' | external | ' + localTime(new Date()) + ' | kind=' + kind + (ref === '' ? '' : ' | ref=' + ref) + ' | hop=' + hop + ']';
        const entry = await deliverOnce({
          eventId: 'evt-' + randomUUID(),
          sessionId,
          from: fromId,
          source: 'external',
          hop,
          mode: 'queue',
          kind,
          ref,
          text: header + '\n' + text
        });
        sendJson(res, entry.ok ? 200 : 409, { ok: entry.ok, ...entry, fromPeerId: fromId, fromName });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error), code: (error && error.code) || null });
      }
    }

    // ---- public HTTP (loopback + shared token) ----
    const publicHandler = async (req, res) => {
      const remote = req.socket?.remoteAddress;
      if (!isLoopback(remote)) {
        sendJson(res, 403, { ok: false, error: 'loopback-only' });
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const route = url.pathname;
      if (route === EXTERNAL_SEND_PATH) {
        await externalSendHandler(req, res);
        return;
      }
      if (route === CODEX_REGISTER_PATH || route === CODEX_UNREGISTER_PATH || route === CODEX_PEERS_PATH) {
        await codexPeerHandler(req, res, route);
        return;
      }
      const expected = readToken();
      if (expected === null) {
        sendJson(res, 500, { ok: false, error: 'token-not-configured' });
        return;
      }
      if (String(req.headers['x-bus-token'] ?? '') !== expected) {
        sendJson(res, 401, { ok: false, error: 'bad-token' });
        return;
      }
      try {
        const settings = readSettings();
        if (route === BASE + '/agents' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, agents: adminListAgents() });
          return;
        }
        if (route === BASE + '/waiting' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, waiting: readWaiting().waiting });
          return;
        }
        if (route === BASE + '/log' && req.method === 'GET') {
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
          const result = await adminAction('listLog', { limit });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (route === BASE + '/admin' && req.method === 'POST') {
          const rawBody = await readRawBody(req);
          const hmac = verifyHmac(req, rawBody, settings);
          if (!hmac.ok) {
            sendJson(res, 401, { ok: false, error: hmac.reason });
            return;
          }
          const payload = parseJson(rawBody);
          const result = await adminAction(payload.action, payload);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (route === BASE + '/signal' && req.method === 'POST') {
          const rawBody = await readRawBody(req);
          const hmac = verifyHmac(req, rawBody, settings);
          if (!hmac.ok) {
            sendJson(res, 401, { ok: false, error: hmac.reason });
            return;
          }
          const payload = parseJson(rawBody);
          if (typeof payload.source !== 'string' || payload.source === '') {
            sendJson(res, 400, { ok: false, error: 'source-required' });
            return;
          }
          const observationId = 'obs-' + randomUUID();
          const now = new Date();
          const observation = {
            observationId,
            source: String(payload.source),
            type: String(payload.type || payload.kind || 'message'),
            from: String(payload.from || 'owner'),
            text: typeof payload.text === 'string' ? payload.text : '',
            at: isoNow(now),
            inboxPath: inboxPathFor(String(payload.source), now)
          };
          appendFileSync(observation.inboxPath, JSON.stringify(observation) + '\n', 'utf8');
          const window = receiveObservation(observation);
          sendJson(res, 200, {
            ok: true,
            observationId,
            windowClosesAt: isoNow(new Date(window.closesAt)),
            windowSize: window.observations.length
          });
          return;
        }
        if (route === BASE + '/deliver' && req.method === 'POST') {
          const rawBody = await readRawBody(req);
          const hmac = verifyHmac(req, rawBody, settings);
          if (!hmac.ok) {
            sendJson(res, 401, { ok: false, error: hmac.reason });
            return;
          }
          const payload = parseJson(rawBody);
          const sessionId = String(payload.sessionId || '').trim();
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          if (sessionId === '' || text === '') {
            sendJson(res, 400, { ok: false, error: 'sessionId-and-text-required' });
            return;
          }
          const agents = readAgents().agents;
          const target = findAgent(agents, sessionId);
          const name = (target && target.name) || sessionId;
          const header = '[session-bus | owner → ' + name + ' | direct | ' + localTime(new Date()) + ']';
          const entry = await deliverOnce({
            eventId: 'evt-' + randomUUID(),
            sessionId,
            from: 'owner',
            source: 'owner',
            hop: 0,
            text: header + '\n' + text
          });
          sendJson(res, entry.ok ? 200 : 409, { ok: entry.ok, ...entry });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not-found' });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error), code: (error && error.code) || null });
      }
    };

    // ---- browser admin API (same-origin cookie fence via connection.fetch) ----
    const adminHandler = async (request) => {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const action = url.searchParams.get('action') || '';
        if (request.method === 'GET') {
          const result = await adminAction(action === '' ? 'listAgents' : action, {});
          return jsonResponse({ ok: true, ...result });
        }
        if (request.method === 'POST') {
          const raw = await request.text();
          const payload = parseJson(raw);
          const result = await adminAction(payload.action, payload);
          return jsonResponse({ ok: true, ...result });
        }
        return jsonResponse({ ok: false, error: 'method-not-allowed' }, 405);
      } catch (error) {
        return jsonResponse({ ok: false, error: String((error && error.message) || error), code: (error && error.code) || null }, 400);
      }
    };

    const output = {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    };

    function callerOf(exec) {
      const agent = exec && exec.agent;
      return agent && typeof agent.id === 'string' ? agent.id : null;
    }

    function callerName(sessionId) {
      const agent = findAgent(readAgents().agents, sessionId);
      return (agent && agent.name) || sessionId;
    }

    const listAgentsTool = {
      name: 'bus_peers',
      description:
        'Cross-session peers (session-bus). Lists OTHER DSH sessions registered on this machine — sessions run by the same human, not subagents of this session. Each entry reports status (idle|running), pendingWaits (external-event waits registered with bus_wait_for), and pendingMessages (inbox messages not processed yet; 0 when the session has no live agent). memoryPool is the session\'s own memory directory (where its decisions/backlog are recorded) — read it to recover context after compaction instead of asking. Use the counts to choose a delivery mode: status=idle -> queue (steer is meaningless); status=running and pendingMessages=0 -> queue (the session has no backlog, your message is next in line); status=running and pendingMessages>0 -> the session already has queued deliveries, so an important message sent as mode=steer reaches its next step boundary instead of waiting behind them. Use bus_deliver to message them; to wait for an external event use bus_wait_for. (Previously named bus_list_agents; renamed to avoid confusion with list_agents. The old waitingCount field is now pendingWaits, and is not a message count.) Entries with adapter:"codex" (sessionId codex:<thread-uuid>) are external Codex thread peers: queue only, capabilities {queue:true,steer:false,abort:false,ack:false}, status "external", pendingMessages null (unknown; not a count).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      execute: async () => {
        const dsh = adminListAgents().map(({ sessionId, name, role, knows, enabled, allowFrom, allowInterrupt, allowAbort, memoryPool, pendingWaits, pendingMessages }) => ({
          sessionId,
          name,
          role,
          knows,
          enabled,
          allowFrom,
          allowInterrupt: allowInterrupt !== false,
          allowAbort: allowAbort === true,
          memoryPool: typeof memoryPool === 'string' ? memoryPool : '',
          pendingWaits: Number(pendingWaits) || 0,
          pendingMessages: Number(pendingMessages) || 0,
          status: String(liveAgentStatus(sessionId) || 'unknown')
        }));
        const codex = readPeers().peers.filter((peer) => peer && peer.adapter === 'codex').map((peer) => Object.assign(publicCodexPeer(peer), {
          allowFrom: Array.isArray(peer.allowFrom) ? peer.allowFrom : ['*'],
          memoryPool: '',
          pendingWaits: 0,
          pendingMessages: null
        }));
        return { agents: dsh.concat(codex) };
      }
    };

    const deliverTool = {
      name: 'bus_deliver',
      description:
        'Deliver a one-shot message to another registered DSH session (cross-session bus). Target MUST be a sessionId from bus_peers. Choose mode deliberately:\n- queue (default) — waits behind the recipient\'s current turn. Use for orders, status sync, notices, non-urgent follow-ups.\n- steer — inserted at the recipient\'s NEXT STEP boundary; it does not discard completed work, but the recipient sees your new direction earlier. Use when it is heading the wrong way or you have critical information it needs mid-run. Current-step work may be wasted, never lost.\n- abort — hard-stops the recipient\'s active turn (cancel; pending queue is kept). Side effects are NOT rolled back and there is no resume hook; use only when the recipient is stuck (e.g. a tool with no response). Disabled by default; enable per-session in the plugin settings. Requires reason.\nQueue deliveries MERGE: when this sender already has a pending block in the recipient\'s inbox, the new text is appended into that block instead of queueing another message, so the inbox holds at most one block per sender. Within a merged block, entries sharing the same ref are marked [旧] except the latest [最新]; old entries are never deleted. A steer also packs the recipient\'s pending ordinary queue blocks into one emergency message and removes them from the queue (only if it fits the size cap). The return reports agentStatus, inboxCount (messages the recipient still has to process), merged, and packed (number of backlog blocks folded into a steer). kind defaults to notice.\nAsk yourself: if the recipient saw this after finishing, would that clearly waste work? Yes → steer; no → queue.\nIf the bus_* tools are unavailable (plugin not loaded), inspect the profile bundles; do NOT substitute list_agents (it lists only this session\'s own subagents).\nRelated: bus_peers (who exists), bus_wait_for (wait for external events), bus_list_waiting / bus_clear_waiting (manage your own waits). Targets whose sessionId is codex:<thread-uuid> are external Codex thread peers (adapter:"codex" in bus_peers); they support ONLY queue — steer/abort are rejected. Codex deliveries report delivery:"queued" (accepted into Codex queue; wake not attempted) or deliveryUnknown (do NOT retry blindly). There is no processed ack for Codex.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target session id returned by bus_peers. Do not invent ids or take them from list_agents output.' },
          text: { type: 'string', description: 'Short message, or a workspace file path to hand off. Keep it short; details belong in the file.' },
          hop: { type: 'number', description: 'Wake-up chain hop. Omit for a fresh delivery; a relay forwarding a wake-up must pass the hop it received so the bus can stop loops (max-hop).' },
          mode: {
            type: 'string',
            enum: ['queue', 'steer', 'abort'],
            description: 'queue=after the current turn (default); steer=next step boundary, keeps completed work; abort=hard cancel, no rollback, disabled by default.'
          },
          kind: {
            type: 'string',
            enum: ['decision', 'blocker', 'handoff', 'notice'],
            description: 'Message nature (default notice): decision=needs an answer; blocker=needs an action; handoff=material, no reply expected; notice=just informing. Receiver replies only to decision/blocker.'
          },
          ref: {
            type: 'string',
            description: 'Optional topic key for the same fact (e.g. "Whisperer#collider"). Within one merged block, entries sharing a ref are marked [旧] except the latest [最新]; old entries are never deleted.'
          },
          reason: { type: 'string', description: 'Why this delivery is urgent. Required for abort; shown verbatim in the recipient\'s message header. Omit for queue; optional for steer.' },
          resumeHint: { type: 'string', description: 'Where the recipient should resume if it changed course. Recommended with steer/abort; without it the recipient may not know where you interrupted.' }
        },
        required: ['sessionId', 'text'],
        additionalProperties: false
      },
      output,
      execute: async (args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_deliver: no calling session');
        const sessionId = String(args && args.sessionId ? args.sessionId : '').trim();
        const text = String(args && args.text ? args.text : '').trim();
        if (sessionId === '' || text === '') throw new Error('bus_deliver: sessionId and text are required');
        const refArg = args && typeof args.ref === 'string' ? args.ref.replace(/[|\]\n]/g, ' ').trim().slice(0, 120) : '';
        const kindArg = args && typeof args.kind === 'string' ? args.kind : 'notice';
        const kind = ['decision', 'blocker', 'handoff', 'notice'].includes(kindArg) ? kindArg : 'notice';
        const modeArg = args && typeof args.mode === 'string' ? args.mode : 'queue';
        const mode = modeArg === 'steer' || modeArg === 'abort' ? modeArg : 'queue';
        const reason = args && typeof args.reason === 'string' ? args.reason.trim() : '';
        const resumeHint = args && typeof args.resumeHint === 'string' ? args.resumeHint.trim() : '';
        if (mode === 'abort' && reason === '') throw new Error('bus_deliver: reason is required when mode=abort');
        let turn = null;
        try {
          const session = exec && exec.agent ? exec.agent.session : null;
          const events = session && typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
          for (let index = events.length - 1; index >= 0; index -= 1) {
            if (events[index] && events[index].type === 'turn/start') {
              turn = events[index].data ? events[index].data.turn : null;
              break;
            }
          }
        } catch (_error) {}
        const toolCallId = exec && typeof exec.callId === 'string' ? exec.callId : null;
        const hop = Number.isFinite(Number(args.hop)) ? Number(args.hop) + 1 : 1;
        const codexTarget = findCodexPeer(readPeers().peers, sessionId);
        let header;
        if (codexTarget !== undefined) {
          header = '[session-bus | ' + callerName(caller) + ' → ' + codexTarget.name + ' | external | ' + localTime(new Date()) + ' | kind=' + kind;
          if (refArg !== '') header += ' | ref=' + refArg;
          header += ' | hop=' + hop + ']';
        } else {
          header = '[session-bus | ' + callerName(caller) + ' → ' + callerName(sessionId) + ' | session | ' + localTime(new Date()) + ' | kind=' + kind;
          if (refArg !== '') header += ' | ref=' + refArg;
          if (mode === 'steer') header += ' | 紧急';
          header += ']';
        }
        const entry = await deliverOnce({
          eventId: 'evt-' + randomUUID(),
          sessionId,
          from: caller,
          source: 'session',
          hop,
          mode,
          reason,
          resumeHint,
          kind,
          ref: refArg,
          turn,
          toolCallId,
          text: header + '\n' + text
        });
        if (entry.deliveryUnknown === true) {
          return {
            ok: false,
            status: 'deliveryUnknown',
            sessionId,
            hop,
            mode: entry.mode,
            kind,
            ref: refArg,
            adapter: entry.adapter || null,
            delivery: entry.delivery || null,
            reason: entry.reason || 'codex-queue-unknown',
            note: entry.note,
            request: entry
          };
        }
        if (!entry.ok) throw new Error('bus_deliver failed: ' + String(entry.reason || 'unknown'));
        return {
          ok: true,
          sessionId,
          hop,
          mode: entry.mode,
          kind,
          ref: refArg,
          agentStatus: entry.agentStatus,
          inboxCount: entry.inboxCount,
          merged: entry.merged === true,
          packed: entry.packed === 0 ? 0 : entry.packed === undefined ? 0 : entry.packed,
          adapter: entry.adapter || null,
          delivery: entry.delivery || null,
          queueId: entry.queueId || null,
          wake: entry.wake || null,
          note: entry.note,
          request: entry
        };
      }
    };

    const recentTool = {
      name: 'bus_recent',
      description:
        'Look back at deliveries THIS session sent on the session bus and whether each is still pending in the recipient inbox. Merged deliveries share one blockId; membership is checked by blockId, not by each original message id. Reads only a LIVE agent inbox: a session without a live agent is reported as unknown and is NOT woken (bus_recent never calls resolveAgent). Use it before sending again: if the thing is already pending, do not repeat it. Codex peer deliveries (to codex:<uuid>) are not pending/taken inbox items: they appear in queued / deliveryUnknown / failed with their adapter status; deliveryUnknown means do NOT retry blindly.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Peer to inspect (a sessionId from bus_peers). Omit to inspect deliveries to every peer.'
          },
          limit: {
            type: 'number',
            description: 'How many most recent deliveries to inspect, 1-30; default 10.'
          }
        },
        additionalProperties: false
      },
      output,
      execute: async (args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_recent: no calling session');
        const target = args && typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
        const requested = Number(args && args.limit);
        const limit = Number.isFinite(requested) ? Math.min(30, Math.max(1, Math.trunc(requested))) : 10;
        const records = readRecentRecords().filter((record) => record.from === caller && (target === '' || record.to === target));
        const selected = records.slice(-limit).reverse();
        const liveCache = new Map();
        const pendingByBlock = new Map();
        const pending = [];
        const taken = [];
        const unknownByTarget = new Map();
        const queued = [];
        const deliveryUnknown = [];
        const failed = [];
        for (const record of selected) {
          if (record.adapter === 'codex' || String(record.to || '').indexOf('codex:') === 0) {
            const item = { at: record.at, to: record.to, kind: record.kind, ref: record.ref || '', summary: record.summary, status: record.delivery || 'unknown', queueId: record.queueId || null, wake: record.wake || null };
            if (record.delivery === 'queued') queued.push(item);
            else if (record.delivery === 'deliveryUnknown') deliveryUnknown.push(item);
            else failed.push(item);
            continue;
          }
          let live = liveCache.get(record.to);
          if (live === undefined) {
            try {
              live = c.agents.get(record.to) || null;
            } catch (_error) {
              live = null;
            }
            liveCache.set(record.to, live);
          }
          const base = {
            at: record.at,
            to: record.to,
            kind: record.kind,
            ref: record.ref || '',
            blockId: record.blockId,
            summary: record.summary
          };
          if (live === null) {
            const previous = unknownByTarget.get(record.to) || { to: record.to, count: 0, note: 'no live agent; not woken' };
            previous.count += 1;
            unknownByTarget.set(record.to, previous);
            continue;
          }
          const ids = new Set([...live.inbox.nextTurn, ...live.inbox.nextStep].map((message) => message.id));
          if (ids.has(record.blockId)) {
            if (!pendingByBlock.has(record.blockId)) pendingByBlock.set(record.blockId, { blockId: record.blockId, to: record.to, entries: [] });
            pendingByBlock.get(record.blockId).entries.push(base);
          } else {
            taken.push(Object.assign({ status: 'taken' }, base));
          }
        }
        for (const value of pendingByBlock.values()) pending.push(value);
        return {
          ok: true,
          target: target === '' ? null : target,
          limit,
          pending,
          taken,
          unknown: [...unknownByTarget.values()],
          queued,
          deliveryUnknown,
          failed
        };
      }
    };

    const waitTool = {
      name: 'bus_wait_for',
      description:
        'Register a one-shot wait on the session bus: when a matching EXTERNAL signal arrives (for example a Feishu message routed to this session), this session is woken with a short pointer. Use it instead of busy-polling for an out-of-band event. Do NOT use it to wait for another session\'s reply — contact sessions with bus_deliver and inspect them with bus_peers. Waits expire automatically; manage them with bus_list_waiting and bus_clear_waiting.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Signal source to wait for. Ask which sources this bus exposes; e.g. feishu. A wait for an unknown source never fires.' },
          match: { type: 'object', description: 'Match rules; omitted fields do not restrict. Example: {ownerOnly:true, type:"image", textContains:["鲸鱼"]}. Keep it as narrow as the event allows.', additionalProperties: true },
          reason: { type: 'string', description: 'One sentence shown in the settings page and the wake-up message; helps the human understand why this session is parked.' },
          ttlSeconds: { type: 'number', description: 'Lifetime in seconds; defaults to the bus setting (1800). Keep it short unless the external event is known to be slow.' },
          consume: { type: 'string', enum: ['once'], description: 'Consumption mode; only once is supported — omit it.' }
        },
        required: ['source'],
        additionalProperties: false
      },
      output,
      execute: async (args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_wait_for: no calling session');
        const source = String(args && args.source ? args.source : '').trim();
        if (source === '') throw new Error('bus_wait_for: source is required');
        const settings = readSettings();
        const ttl = Number(args.ttlSeconds) > 0 ? Number(args.ttlSeconds) : settings.defaultTtlSeconds;
        const now = new Date();
        const item = {
          id: 'wait-' + randomUUID(),
          sessionId: caller,
          reason: typeof args.reason === 'string' ? args.reason : null,
          source,
          match: args.match && typeof args.match === 'object' ? args.match : {},
          createdAt: isoNow(now),
          expiresAt: isoNow(new Date(now.getTime() + ttl * 1000)),
          consume: 'once',
          stale: false
        };
        await withStoreLock(() => {
          const waiting = readWaiting().waiting;
          waiting.push(item);
          writeWaiting(waiting);
        });
        return { ok: true, item };
      }
    };

    const registerTool = {
      name: 'bus_register',
      description:
        'Register or update a session record on the session bus. Omit sessionId to register or update YOURSELF (the calling agent id); pass sessionId to edit another session. Self edits may change every field. Editing another session requires reason and may change only name/role/knows/memoryPool by default; its permission fields (allowFrom, allowInterrupt, allowAbort, enabled) and renaming require force:true plus reason. Upsert semantics: provided fields merge into the record, a new id is created, and originalSessionId renames an existing record (its waits migrate). Every change is appended to state/registry.jsonl.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Target session id. Omit to edit the calling session itself.' },
          originalSessionId: {
            type: 'string',
            description: 'Existing id to rename. Requires sessionId as the new id; renaming another session also requires force and reason.'
          },
          name: { type: 'string', description: 'Display name.' },
          role: { type: 'string', description: 'One-line responsibility.' },
          knows: { type: 'array', items: { type: 'string' }, description: 'Topics or assets this session understands.' },
          memoryPool: { type: 'string', description: 'Path to this session memory directory.' },
          allowFrom: { type: 'array', items: { type: 'string' }, description: 'Who may deliver to it; ["*"] means any peer.' },
          allowInterrupt: { type: 'boolean', description: 'Accept steer deliveries (default true).' },
          allowAbort: { type: 'boolean', description: 'Accept abort deliveries (default false).' },
          enabled: { type: 'boolean', description: 'Keep the record active; false disables it.' },
          reason: { type: 'string', description: 'Why this change is needed. Required when editing another session.' },
          force: { type: 'boolean', description: 'Allow editing another session permission fields or renaming it. Requires reason.' }
        },
        additionalProperties: false
      },
      output,
      execute: async (args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_register: no calling session');
        const input = args && typeof args === 'object' ? args : {};
        const requestedId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const targetId = requestedId === '' ? caller : requestedId;
        const isSelf = targetId === caller;
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        const force = input.force === true;
        const originalSessionId = typeof input.originalSessionId === 'string' ? input.originalSessionId.trim() : '';
        if (originalSessionId !== '') {
          if (requestedId === '') throw new Error('bus_register: sessionId (the new id) is required when originalSessionId is given');
          if (originalSessionId !== caller && !force) throw new Error('bus_register: renaming another session requires force:true and reason');
        }
        if (!isSelf && reason === '') throw new Error('bus_register: reason is required when editing another session');

        const provided = {};
        const permissionFields = [];
        if (Object.prototype.hasOwnProperty.call(input, 'name')) provided.name = String(input.name || '').trim();
        if (Object.prototype.hasOwnProperty.call(input, 'role')) provided.role = String(input.role || '');
        if (Object.prototype.hasOwnProperty.call(input, 'knows')) provided.knows = Array.isArray(input.knows) ? input.knows.map(String).filter(Boolean) : [];
        if (Object.prototype.hasOwnProperty.call(input, 'memoryPool')) provided.memoryPool = String(input.memoryPool || '').trim();
        if (Object.prototype.hasOwnProperty.call(input, 'allowFrom')) {
          provided.allowFrom = Array.isArray(input.allowFrom) ? input.allowFrom.map(String).filter(Boolean) : [];
          permissionFields.push('allowFrom');
        }
        if (Object.prototype.hasOwnProperty.call(input, 'allowInterrupt')) {
          provided.allowInterrupt = input.allowInterrupt === true;
          permissionFields.push('allowInterrupt');
        }
        if (Object.prototype.hasOwnProperty.call(input, 'allowAbort')) {
          provided.allowAbort = input.allowAbort === true;
          permissionFields.push('allowAbort');
        }
        if (Object.prototype.hasOwnProperty.call(input, 'enabled')) {
          provided.enabled = input.enabled !== false;
          permissionFields.push('enabled');
        }
        if (!isSelf && permissionFields.length > 0 && !force) {
          throw new Error('bus_register: editing another session permission fields (' + permissionFields.join(', ') + ') requires force:true');
        }
        if (Object.keys(provided).length === 0 && originalSessionId === '') throw new Error('bus_register: no fields to write');

        let outcome = 'updated';
        let before = null;
        let after = null;
        await withStoreLock(() => {
          const agents = readAgents().agents;
          const original = originalSessionId !== '' ? originalSessionId : targetId;
          const index = agents.findIndex((candidate) => candidate.sessionId === original);
          if (originalSessionId !== '') {
            if (index < 0) throw Object.assign(new Error('original sessionId not found: ' + originalSessionId), { code: 'not-found' });
            if (agents.some((candidate, candidateIndex) => candidateIndex !== index && candidate.sessionId === targetId)) {
              throw Object.assign(new Error('sessionId already exists: ' + targetId), { code: 'conflict' });
            }
            before = JSON.parse(JSON.stringify(agents[index]));
            agents[index] = Object.assign({}, agents[index], provided, { sessionId: targetId, updatedAt: isoNow(new Date()) });
            after = JSON.parse(JSON.stringify(agents[index]));
            writeWaiting(readWaiting().waiting.map((item) => (item.sessionId === originalSessionId ? Object.assign({}, item, { sessionId: targetId }) : item)));
            outcome = 'renamed';
          } else if (index >= 0) {
            before = JSON.parse(JSON.stringify(agents[index]));
            agents[index] = Object.assign({}, agents[index], provided, { updatedAt: isoNow(new Date()) });
            after = JSON.parse(JSON.stringify(agents[index]));
          } else {
            const record = Object.assign({ sessionId: targetId }, provided, { updatedAt: isoNow(new Date()) });
            if (record.name === undefined || record.name === '') record.name = targetId;
            if (record.role === undefined) record.role = '';
            if (record.knows === undefined) record.knows = [];
            if (record.memoryPool === undefined) record.memoryPool = '';
            if (record.allowFrom === undefined) record.allowFrom = ['*'];
            if (record.allowInterrupt === undefined) record.allowInterrupt = true;
            if (record.allowAbort === undefined) record.allowAbort = false;
            if (record.enabled === undefined) record.enabled = true;
            agents.push(record);
            after = JSON.parse(JSON.stringify(record));
            outcome = 'created';
          }
          writeAgents(agents);
          try {
            appendFileSync(
              REGISTRY_FILE,
              JSON.stringify({
                at: isoNow(new Date()),
                by: caller,
                target: targetId,
                originalSessionId: originalSessionId === '' ? null : originalSessionId,
                outcome,
                fields: Object.keys(provided),
                reason: reason === '' ? null : reason,
                force,
                before,
                after
              }) + '\n',
              'utf8'
            );
          } catch (_error) {}
        });
        const updated = readAgents().agents.find((candidate) => candidate.sessionId === targetId) || null;
        return { ok: true, outcome, by: caller, target: targetId, fields: Object.keys(provided), agent: updated };
      }
    };

    const listWaitingTool = {
      name: 'bus_list_waiting',
      description:
        'List the waits THIS session registered on the session bus (never other sessions\'). Use it before bus_clear_waiting to find the id you want to remove, or to check whether an external-event wait is still pending or about to expire.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      execute: async (_args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_list_waiting: no calling session');
        return { waiting: readWaiting().waiting.filter((item) => item.sessionId === caller) };
      }
    };

    const clearWaitingTool = {
      name: 'bus_clear_waiting',
      description:
        'Clear waits registered by THIS session. Omit id to clear all of them; pass an id from bus_list_waiting to clear one. Use it when the event you were waiting for no longer matters — an expired or stale wait is harmless, but a forgotten wait still wakes you later.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'Specific wait id; omitted clears every wait of this session.' } }, additionalProperties: false },
      output,
      execute: async (args, exec) => {
        const caller = callerOf(exec);
        if (caller === null) throw new Error('bus_clear_waiting: no calling session');
        const id = typeof args.id === 'string' ? args.id : null;
        let cleared = 0;
        await withStoreLock(() => {
          const next = readWaiting().waiting.filter((item) => {
            const mine = item.sessionId === caller;
            const selected = id === null ? mine : mine && item.id === id;
            if (selected) cleared += 1;
            return !selected;
          });
          writeWaiting(next);
        });
        return { ok: true, cleared };
      }
    };

    c.effect(() => {
      const disposers = PUBLIC_PATHS.map((routePath) => c.webServer.register({ kind: 'exact', path: routePath, handler: publicHandler, auth: 'anonymous' }));
      disposers.push(c.connection.fetch.register({ path: ADMIN_PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: adminHandler }));
      publishOrigin(0);
      return () => {
        if (originTimer !== null) {
          clearTimeout(originTimer);
          originTimer = null;
        }
        for (const dispose of disposers) {
          try {
            dispose();
          } catch (_error) {}
        }
      };
    });
    c.effect(() => c.tools.register(listAgentsTool));
    c.effect(() => c.tools.register(registerTool));
    c.effect(() => c.tools.register(deliverTool));
    c.effect(() => c.tools.register(recentTool));
    c.effect(() => c.tools.register(waitTool));
    c.effect(() => c.tools.register(listWaitingTool));
    c.effect(() => c.tools.register(clearWaitingTool));
    c.effect(() => {
      const timer = setInterval(() => {
        sweepNow().catch((error) => log('sweep failed: ' + String((error && error.message) || error)));
      }, 60000);
      return () => clearInterval(timer);
    });
    sweepNow().catch((error) => log('startup sweep failed: ' + String((error && error.message) || error)));
    log('ready at ' + BASE + ' (store ' + BUS_DIR + ')');
  });
}
