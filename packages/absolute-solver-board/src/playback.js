// Local playback: one WAV after another, never in parallel.
//
// The board path is `BoardSession.play()`; this is the other half — sound on the machine the
// World runs on. A single long-lived player process reads one JSON line per segment and
// answers when the segment has finished, so "played" is a real end, not a write.
//
// The player itself is `player.ps1` (System.Media.SoundPlayer.PlaySync). It is spawned once
// and reused; a crashed player is reported, never silently replaced mid-sequence.

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PLAYER_SCRIPT = fileURLToPath(new URL('./player.ps1', import.meta.url));

export class LocalPlayer {
  /**
   * @param {{spawn?: Function, platform?: string, timeoutMs?: number}} options
   */
  constructor({ spawn = nodeSpawn, platform = process.platform, timeoutMs = 120000 } = {}) {
    this.spawn = spawn;
    this.platform = platform;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.pending = new Map();
    this.buffer = '';
    this.lastError = null;
  }

  argv() {
    if (this.platform === 'win32') {
      return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PLAYER_SCRIPT]];
    }
    return ['pwsh', ['-NoProfile', '-File', PLAYER_SCRIPT]];
  }

  ensure() {
    if (this.child) return this.child;
    const [file, args] = this.argv();
    const child = this.spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => this.receive(String(chunk)));
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.lastError = text.slice(0, 300);
    });
    const finish = (reason) => {
      if (this.child === child) {
        this.child = null;
        this.lastError = `player exited: ${reason}`;
        for (const [id, waiter] of this.pending) {
          this.pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.resolve({ ok: false, error: this.lastError });
        }
      }
    };
    child.on?.('exit', (code) => finish(`exit ${code}`));
    child.on?.('error', (error) => finish(String(error?.message ?? error)));
    this.child = child;
    return child;
  }

  receive(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      const waiter = this.pending.get(frame?.id);
      if (!waiter) continue;
      this.pending.delete(frame.id);
      clearTimeout(waiter.timer);
      if (frame.error) waiter.resolve({ ok: false, error: String(frame.error) });
      else waiter.resolve({ ok: true, done: frame.done === true, ms: frame.ms ?? null });
    }
  }

  /** Play one file to its end. Resolves `{ok:true, ms}` only when the player said it finished. */
  play(path) {
    if (typeof path !== 'string' || !path.trim()) return Promise.resolve({ ok: false, error: 'missing_path' });
    let child;
    try {
      child = this.ensure();
    } catch (error) {
      return Promise.resolve({ ok: false, error: String(error?.message ?? error) });
    }
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'play_timeout' });
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, path })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: String(error?.message ?? error) });
      }
    });
  }

  close() {
    if (!this.child) return;
    try { this.child.stdin?.end(); } catch { /* already closed */ }
    try { this.child.kill?.(); } catch { /* already gone */ }
    this.child = null;
  }
}

/** Play one WAV on the board. `session` is the transport; `wav` is a Buffer. */
export function playBoard(session, wav, options = {}) {
  if (!session || typeof session.play !== 'function') {
    return Promise.resolve({ ok: false, error: 'board_session_missing' });
  }
  return session.play(wav, options);
}
