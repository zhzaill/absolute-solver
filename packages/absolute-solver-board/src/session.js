// One SSH session, many requests.
//
// A board's sshd costs about two seconds to open a session; that is the delay an operator
// feels, not the control loop. This keeps one transport process alive running `board_agent.py`
// and multiplexes line-oriented requests over its stdin/stdout. Every call after the first
// costs a socket read or one local command on the board — no new session, no re-auth.
//
// It is a transport, not a policy layer: it runs the caller's configured commands and hands
// back their own stdout/stderr/exit code. It does not know the device, the robot or the
// vendor — `argvFor` is the caller's answer to "how do I authenticate to this board".

import { readFile } from 'node:fs/promises';

export const SESSION_SCHEMA = 'absolute-solver.board-session/v1';
const START_TIMEOUT_MS = 20000;
const DEFAULT_TIMEOUT_MS = 20000;
const ID = /^[A-Za-z0-9_.:@/-]{1,128}$/;

const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

export class BoardSession {
  /**
   * @param {{argvFor: Function, file?: string, deps?: object}} options
   *   `argvFor(remoteCommand)` returns the full argv that runs one shell command on the board.
   *   Host, port, host key and password stay the caller's business, so this package never
   *   knows how a particular board authenticates.
   *   `deps`: `spawn`, `agentSource`, `walkSource`, `startTimeoutMs`, `retryDelayMs`.
   */
  constructor({ argvFor, file = 'plink', deps = {} } = {}) {
    this.argvFor = argvFor;
    this.file = file;
    this.deps = deps;
    this.spawn = deps.spawn ?? null;
    this.source = deps.agentSource ?? (() => readFile(new URL('./board_agent.py', import.meta.url), 'utf8'));
    // A walk helper belongs to whichever device package has one; this transport only forwards it.
    this.walkSource = deps.walkSource ?? null;
    // The board player is this package's own: audio segments are a board capability, not a
    // device-specific one.
    this.playSource = deps.playSource ?? (() => readFile(new URL('./duck_player.py', import.meta.url), 'utf8'));
    this.playLoaded = false;
    this.walkLoaded = false;
    this.walks = new Map();
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.hello = null;
    this.lastError = null;
    this.closed = false;
    this.starting = null;
    this.lastFailureAt = 0;
    // A dead session must not be retried on every poll: one attempt per window, so a board
    // that is off costs nothing while the one-shot SSH path keeps working.
    this.retryDelayMs = Number(deps.retryDelayMs) || 15000;
  }

  /** Give the agent the board player's source once; audio segments then run through it. */
  async loadPlay() {
    if (!this.playSource || !this.available()) return false;
    const source = await this.playSource();
    const reply = await this.request('load-play', { source }, { timeoutMs: 15000 });
    this.playLoaded = reply.ok === true;
    if (!this.playLoaded) this.lastError = reply.error ?? 'play_source_rejected';
    return this.playLoaded;
  }

  /**
   * Play one WAV segment on the board and return the player's own receipt.
   * `wav` is a Buffer; the board decides the device and gain.
   */
  async play(wav, { device, gain, timeoutMs = 30000 } = {}) {
    if (!this.available()) return { ok: false, error: 'session_not_started' };
    if (!this.playLoaded) await this.loadPlay();
    if (!this.playLoaded) return { ok: false, error: this.lastError ?? 'play_source_not_loaded' };
    const payload = Buffer.isBuffer(wav) ? wav.toString('base64') : Buffer.from(String(wav), 'base64').toString('base64');
    return this.request('play', {
      wav: payload,
      ...(device ? { device } : {}),
      ...(typeof gain === 'number' ? { gain } : {}),
      timeout_ms: timeoutMs,
    }, { timeoutMs: timeoutMs + 10000 });
  }

  /** Start the session; resolves true when the agent said hello. Idempotent. */
  ensure() {
    if (this.hello && !this.closed) return Promise.resolve(true);
    if (this.starting) return this.starting;
    if (this.closed && Date.now() - this.lastFailureAt < this.retryDelayMs) return Promise.resolve(false);
    if (this.closed) this.reset();
    this.starting = this.open().then((ok) => {
      this.starting = null;
      if (ok && this.walkSource) void this.loadWalk();
      if (ok && this.playSource) void this.loadPlay();
      return ok;
    }, (error) => {
      this.starting = null;
      this.lastError = String(error?.message ?? error);
      this.lastFailureAt = Date.now();
      return false;
    });
    return this.starting;
  }

  /** Forget a dead child so the next `ensure()` may open a fresh one. */
  reset() {
    this.closed = false;
    this.child = null;
    this.hello = null;
    this.buffer = '';
    this.walkLoaded = false;
    this.playLoaded = false;
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve({ id, ok: false, error: 'session_reset' });
    }
  }

  /** Give the agent the walk helper's source once; it runs it as a child per intent. */
  async loadWalk() {
    if (!this.walkSource || !this.available()) return false;
    const source = await this.walkSource();
    const reply = await this.request('load-walk', { source }, { timeoutMs: 15000 });
    this.walkLoaded = reply.ok === true;
    if (!this.walkLoaded) this.lastError = reply.error ?? 'walk_source_rejected';
    return this.walkLoaded;
  }

  async open() {
    if (typeof this.argvFor !== 'function') {
      this.lastError = 'session_argv_missing';
      return false;
    }
    const source = await this.source();
    const command = `python3 -u -c ${quote(source)}`;
    const argv = this.argvFor(command);
    const spawn = this.spawn ?? (await import('node:child_process')).spawn;
    const child = spawn.call(null, this.file, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.buffer = '';
    this.hello = null;
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => this.receive(String(chunk)));
    child.stderr?.on('data', (chunk) => { this.lastError = String(chunk).trim().slice(0, 500) || this.lastError; });
    child.on('close', () => this.fail(new Error(this.lastError ?? 'session_closed')));
    child.on('error', (error) => this.fail(error));
    const hello = await new Promise((resolve) => {
      const limit = Number(this.deps.startTimeoutMs) || START_TIMEOUT_MS;
      const timer = setTimeout(() => resolve(null), limit);
      timer.unref?.();
      this.helloWaiter = (value) => {
        clearTimeout(timer);
        this.helloWaiter = null;
        resolve(value);
      };
    });
    if (!hello) {
      this.lastError = this.lastError ?? 'session_start_timeout';
      this.close();
      return false;
    }
    return true;
  }

  receive(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.hello === true) {
        this.hello = message;
        this.helloWaiter?.(message);
        continue;
      }
      if (message.type === 'walk') {
        const entry = this.walks.get(message.callId);
        if (entry?.onLine) {
          try { entry.onLine(message.line); } catch { /* a listener cannot break the session */ }
        }
        continue;
      }
      if (message.type === 'walk-end') {
        const entry = this.walks.get(message.callId);
        if (entry) {
          clearTimeout(entry.timer);
          this.walks.delete(message.callId);
          entry.finish({ ok: true, exit_code: message.exit_code });
        }
        continue;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  fail(error) {
    this.lastError = String(error?.message ?? error).slice(0, 500);
    this.hello = null;
    this.closed = true;
    this.lastFailureAt = Date.now();
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve({ id, ok: false, error: this.lastError });
    }
    for (const [callId, entry] of this.walks) {
      clearTimeout(entry.timer);
      this.walks.delete(callId);
      entry.finish({ ok: false, error: this.lastError });
    }
    this.helloWaiter?.(null);
  }

  /** Send one request and wait for its reply. Never rejects: a dead session is a result. */
  request(op, payload = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.child || this.closed || !this.hello) {
      return Promise.resolve({ ok: false, error: this.lastError ?? 'session_not_started' });
    }
    const id = String(this.nextId++);
    const line = JSON.stringify({ id, op, ...payload });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'session_timeout' });
      }, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      try {
        this.child.stdin.write(`${line}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: String(error?.message ?? error) });
      }
    });
  }

  available() {
    return Boolean(this.child && this.hello && !this.closed);
  }

  /** The latest subscribed frame, as `{ frame, seq, age_ms }`. */
  async state() {
    const reply = await this.request('state', {}, { timeoutMs: 5000 });
    if (!reply.ok) return null;
    return { frame: reply.frame, seq: reply.seq, age_ms: reply.age_ms };
  }

  /**
   * Run one walk intent over the session. `onLine` receives each `microduck.walk/v1` event as
   * the board prints it; the promise resolves when the helper exits. The agent runs the
   * helper as a child process, so the safety logic is byte-identical to the SSH path.
   */
  async walk(request, { onLine, timeoutMs = 20000 } = {}) {
    if (!this.available()) return { ok: false, error: 'session_not_started' };
    if (!this.walkLoaded) await this.loadWalk();
    if (!this.walkLoaded) return { ok: false, error: this.lastError ?? 'walk_source_not_loaded' };
    const callId = request.callId;
    const entry = { onLine, finish: null, timer: null };
    const done = new Promise((resolve) => { entry.finish = resolve; });
    entry.timer = setTimeout(() => entry.finish({ ok: true, exit_code: null, timed_out: true }), timeoutMs);
    entry.timer.unref?.();
    this.walks.set(callId, entry);
    const started = await this.request('walk', request, { timeoutMs: 15000 });
    if (!started.ok) {
      clearTimeout(entry.timer);
      this.walks.delete(callId);
      return { ok: false, error: started.error ?? 'walk_not_started' };
    }
    return done;
  }

  /** Run one configured command on the board, reusing this session. */
  async run(command, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const reply = await this.request('run', { command, timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 5000 });
    if (reply.ok) return reply;
    return {
      command, exit_code: null, stdout: '', stderr: reply.error ?? 'session_run_failed',
      timed_out: reply.error === 'session_timeout',
    };
  }

  describe() {
    if (this.available()) return { schema: SESSION_SCHEMA, available: true, subscribed: Boolean(this.hello), since: this.hello?.socket ?? null };
    return { schema: SESSION_SCHEMA, available: false, reason: this.lastError ?? 'session_not_started' };
  }

  close() {
    this.closed = true;
    if (this.child) {
      try { this.child.stdin?.end(); } catch { /* already closed */ }
      try { this.child.kill?.(); } catch { /* already gone */ }
    }
    this.fail(new Error('session_closed'));
  }
}
