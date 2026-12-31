// Codex adapter for session-bus (1B): availability, CLI version and queue invocation.
// Transport details stay here; the bus and models only see a peer.
import { execFile } from 'node:child_process';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function createCodexAdapter(options = {}) {
  const execFileImpl = options.execFileImpl || execFile;
  const platform = options.platform || process.platform;

  function run(file, args, runOptions) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        execFileImpl(
          file,
          args,
          Object.assign({ windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, runOptions),
          (error, stdout, stderr) => {
            finish({
              error: error || null,
              stdout: stdout === undefined || stdout === null ? '' : String(stdout),
              stderr: stderr === undefined || stderr === null ? '' : String(stderr)
            });
          }
        );
      } catch (error) {
        finish({ error: error || new Error('exec failed'), stdout: '', stderr: '' });
      }
    });
  }

  async function isRunning() {
    if (platform === 'win32') {
      const res = await run('tasklist', ['/NH', '/FO', 'CSV'], { timeout: 8000 });
      if (res.error) return false;
      const text = (res.stdout || '').toLowerCase();
      return /"chatgpt\.exe"/.test(text) || /"codex\.exe"/.test(text);
    }
    const res = await run('ps', ['-eo', 'comm'], { timeout: 5000 });
    if (res.error) return false;
    return /^(chatgpt|codex)$/im.test(String(res.stdout || '').replace(/\r/g, ''));
  }

  async function checkVersion(binary, requiredVersion) {
    const res = await run(binary, ['--version'], { timeout: 10000 });
    if (res.error) {
      return { ok: false, reason: 'codex-adapter-unavailable', detail: String(res.error.message || res.error).slice(0, 200) };
    }
    const text = (res.stdout + '\n' + res.stderr).trim();
    if (!text.includes(String(requiredVersion || ''))) {
      return { ok: false, reason: 'codex-version-mismatch', detail: text.slice(0, 200) };
    }
    return { ok: true, detail: text.slice(0, 200) };
  }

  async function queue({ binary, threadId, message, timeoutMs = 45000 }) {
    const res = await run(binary, ['queue', '--thread', threadId, '--message', message], { timeout: timeoutMs });
    const combined = (res.stdout || '') + '\n' + (res.stderr || '');
    const match = combined.match(/Queued message\s+(\S+)\s+for thread\s+(\S+)/i);
    if (match) {
      const warning = /could not resume/i.test(combined);
      return {
        status: 'queued',
        queueId: match[1],
        wake: warning ? 'unconfirmed' : 'not-attempted',
        warning: warning ? combined.trim().slice(-500) : null,
        stdout: res.stdout,
        stderr: res.stderr
      };
    }
    const error = res.error;
    if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
      return { status: 'failed', reason: 'codex-adapter-unavailable', detail: String(error.message || error).slice(0, 200) };
    }
    if (error && (error.killed || error.signal || error.code === 'ETIMEDOUT')) {
      return { status: 'deliveryUnknown', reason: 'codex-queue-timeout', detail: String(error.message || error).slice(0, 200) };
    }
    // Spawn happened but no queue receipt was parsed: never assume failure (it may have queued).
    const detail = (res.stderr || res.stdout || (error && error.message) || '').trim().slice(0, 300);
    return {
      status: 'deliveryUnknown',
      reason: error ? 'codex-queue-unknown' : 'codex-queue-no-receipt',
      detail
    };
  }

  return { isRunning, checkVersion, queue };
}
