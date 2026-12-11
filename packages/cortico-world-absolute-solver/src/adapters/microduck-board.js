/**
 * Microduck board adapter — the solver holds the connection itself.
 *
 * One SSH session (`absolute-solver-board`) to the board; no Coo plugin sits in the middle.
 * State is read from the board's own subscription, actions are the board's own commands, and
 * results come back as semantic transitions only. Nothing here waits on a panel: polling is a
 * side observation, and a slow reader loses nothing that the next tick would not show.
 */
import { BoardSession } from 'absolute-solver-board';

const DEFAULT_DEVICE_ID = 'microduck-board';
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const POLL_MS = 1000;
// Named skills the board exposes through `robotctl robot do`; anything else is refused.
const NAMED_SKILLS = ['look_left_and_center', 'roulade', 'kick_left', 'ground_pick', 'sit_toggle'];

export function createMicroduckBoardAdapter(options = {}) {
  const {
    host,
    user = 'radxa',
    port = 22,
    hostKey = '',
    plink = 'plink',
    password = '',
    deviceId = DEFAULT_DEVICE_ID,
    pollMs = POLL_MS,
    createSession = (sessionOptions) => new BoardSession(sessionOptions),
  } = options;
  if (typeof host !== 'string' || !host.trim()) throw new Error('invalid_microduck_host');

  const subscribers = new Set();
  const tracked = new Map();
  let session = null;
  let timer = null;
  let started = false;
  let stopped = false;
  let reason = 'adapter_not_started';
  let last = { policy: null, limp: null, fallen: null, at: null };
  let callSeq = 0;

  const emit = (payload) => {
    for (const subscriber of [...subscribers]) {
      try { subscriber(payload); } catch { /* a consumer error never stops the adapter */ }
    }
  };

  function argvFor(remote) {
    const argv = ['-batch', '-ssh'];
    if (hostKey) argv.push('-hostkey', hostKey);
    if (port && Number(port) !== 22) argv.push('-P', String(port));
    if (password) argv.push('-pw', password);
    argv.push(`${user}@${host}`, remote);
    return argv;
  }

  function frameOf(snapshot) {
    const frame = snapshot?.frame ?? null;
    if (!frame) return null;
    return frame.params && typeof frame.params === 'object' ? frame.params : frame.state ?? null;
  }

  async function poll() {
    if (stopped || !session?.available()) return;
    let snapshot = null;
    try { snapshot = await session.state(); } catch { return; }
    const params = frameOf(snapshot);
    if (!params) return;
    const safety = params.safety ?? {};
    const next = {
      policy: typeof params.policy === 'string' ? params.policy : null,
      limp: typeof safety.limp === 'boolean' ? safety.limp : null,
      fallen: typeof safety.fallen === 'boolean' ? safety.fallen : null,
    };
    last = { ...next, at: new Date().toISOString() };
    if (next.policy !== null && next.policy !== last.policy) { /* noop: last already replaced */ }
    return next;
  }

  function publishChanges(previous, current) {
    if (current.policy !== null && current.policy !== previous.policy) {
      emit({ transition: 'policy', text: `策略 ${current.policy ?? '未知'}`, meta: { from: previous.policy, to: current.policy } });
    }
    if (current.limp !== null && current.limp !== previous.limp) {
      emit({ transition: current.limp ? 'relaxed' : 'energized', text: current.limp ? '卸力' : '上力', meta: { limp: current.limp } });
    }
    if (current.fallen !== null && current.fallen !== previous.fallen) {
      emit({ transition: 'posture', text: current.fallen ? '倒地' : '未报倒地', meta: { fallen: current.fallen } });
    }
  }

  async function readState() {
    if (!session?.available()) return null;
    const snapshot = await session.state().catch(() => null);
    const params = frameOf(snapshot);
    if (!params) return null;
    const safety = params.safety ?? {};
    return {
      policy: typeof params.policy === 'string' ? params.policy : null,
      limp: typeof safety.limp === 'boolean' ? safety.limp : null,
      fallen: typeof safety.fallen === 'boolean' ? safety.fallen : null,
      ageMs: snapshot?.age_ms ?? null,
    };
  }

  async function tick() {
    if (stopped || !session) return;
    // A board that was off at start is not permanently unavailable: retry here and let
    // BoardSession's own cooldown keep a dead board cheap.
    if (!session.available()) {
      const ok = await session.ensure().catch(() => false);
      if (!ok) { reason = session.lastError ?? 'session_unavailable'; return; }
      reason = null;
    }
    const before = last;
    const current = await readState();
    if (!current) return;
    if (before.at !== null) publishChanges(before, current);
    last = { ...current, at: new Date().toISOString() };
  }

  function unavailable() {
    if (stopped) return 'adapter_stopped';
    if (!started) return 'adapter_not_started';
    if (!session?.available()) return reason ?? 'session_unavailable';
    return null;
  }

  return {
    get deviceId() { return deviceId; },

    async start() {
      if (started) return;
      stopped = false;
      session = createSession({ file: plink, argvFor });
      await session.ensure();
      started = true;
      if (!session.available()) {
        reason = session.lastError ?? 'session_unavailable';
        return;
      }
      reason = null;
      await tick();
      timer = setInterval(() => { void tick(); }, Math.max(100, Number(pollMs) || POLL_MS));
      timer.unref?.();
    },

    async stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      session?.close();
      session = null;
      started = false;
    },

    close() { return this.stop(); },

    describe() {
      const blocked = unavailable();
      return {
        deviceId,
        deviceType: 'microduck',
        simulated: false,
        unavailableReason: blocked,
        actions: [{ name: 'play_motion', parameters: { name: NAMED_SKILLS } }, { name: 'stop' }, { name: 'startup' }, { name: 'observe' }],
        state: { ...last },
      };
    },

    async dispatch(action, args = {}, context = {}) {
      const blocked = unavailable();
      if (blocked) return { accepted: false, reason: blocked, simulated: false };
      const callId = context?.callId ?? `board-${++callSeq}`;
      try {
        if (action === 'observe') {
          const state = await readState();
          return { accepted: true, callId, simulated: false, state };
        }
        if (action === 'stop') {
          const result = await session.run('robotctl robot enable --off');
          return { accepted: result.exit_code === 0, callId, simulated: false,
            reason: result.exit_code === 0 ? null : (result.stderr || 'stop_refused'),
            command: result.command };
        }
        if (action === 'startup') {
          // The same two board commands as the duck's own startup tool: power on, then hand over.
          if (args?.held !== true) {
            return { accepted: false, reason: 'init has no balance; hold the duck or set it seated, then retry with held: true', callId, simulated: false };
          }
          const init = await session.run('robotctl robot init');
          if (init.exit_code !== 0) {
            return { accepted: false, reason: init.stderr || 'init_failed', callId, simulated: false, step: 'init' };
          }
          const enable = await session.run('robotctl robot enable');
          return {
            accepted: enable.exit_code === 0,
            reason: enable.exit_code === 0 ? null : (enable.stderr || 'enable_failed'),
            callId, simulated: false, step: enable.exit_code === 0 ? null : 'enable',
          };
        }
        if (action === 'play_motion') {
          const name = typeof args?.name === 'string' ? args.name : '';
          if (!NAMED_SKILLS.includes(name)) return { accepted: false, reason: 'unsupported_action', callId, simulated: false };
          if (!NAME.test(name)) return { accepted: false, reason: 'invalid_arguments', callId, simulated: false };
          const result = await session.run(`robotctl robot do ${name}`);
          return { accepted: result.exit_code === 0, callId, simulated: false,
            reason: result.exit_code === 0 ? null : (result.stderr || 'native_refused'),
            native: result.stdout?.trim().slice(0, 200) ?? null };
        }
        return { accepted: false, reason: 'unsupported_action', callId, simulated: false };
      } catch (error) {
        return { accepted: false, reason: String(error?.message ?? error), callId, simulated: false };
      }
    },

    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },

    state() { return { ...last, reason: unavailable() }; },
  };
}
