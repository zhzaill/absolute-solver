/**
 * KISS / robotd adapter translation layer.
 *
 * The score API has no push channel of its own, so accepted native tasks are
 * watched by a private loop owned by this adapter (>=100 ms). The loop only
 * emits whitelisted semantic transitions; raw receipts, servo arrays and tokens
 * never leave this file. `close()` releases the event outlet and ownership but
 * never cancels a running native task.
 */
const owners = new Set();
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sameDeployment = (a, b) => ['runtime_identity', 'profile_sha256', 'onnx_sha256'].every(key => a?.[key] === b?.[key]);
const MIN_POLL_MS = 100;
const MAX_TRACKED = 16;
const MAX_POLL_FAILURES = 3;
const skill = 'look_left_and_center';

export function createKissAdapter({ consoleUrl = 'http://127.0.0.1:8090', token = '', profileId = '', physical = false,
  fetch: request = globalThis.fetch, requestTimeoutMs = 2000, pollMs = 100 } = {}) {
  const url = new URL(consoleUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('invalid_kiss_url');
  const base = url.origin;
  const deviceId = 'kiss-microduck';
  const intervalMs = Math.max(MIN_POLL_MS, Number.isFinite(pollMs) ? Math.round(pollMs) : MIN_POLL_MS);
  const subscribers = new Set();
  const tracked = new Map();
  let capability = null;
  let reason = 'adapter_not_started';
  let owned = false;
  let stopped = false;
  let timer = null;
  let polling = false;

  const emit = payload => {
    for (const subscriber of [...subscribers]) {
      try { subscriber(payload); } catch { /* a consumer error never stops the machine loop */ }
    }
  };

  const publish = (task, transition) => {
    if (task.lastTransition === transition) return;
    task.lastTransition = transition;
    emit({
      transition, taskId: task.scoreId, callId: task.callId, simulated: false,
      text: `${task.skill} ${transition}`,
      announcement: transition === 'started' ? `开始执行 ${task.skill}` : `${task.skill} ${announcementFor(transition)}`,
    });
  };

  async function json(path, body) {
    const response = await request(`${base}${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
      headers: { Origin: base, 'X-Control-Token': token, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`kiss_http_${response.status}`);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_kiss_response');
    return data;
  }

  function unavailable() {
    if (stopped) return 'adapter_stopped';
    if (!physical) return 'kiss_physical_disabled';
    if (!token) return 'kiss_token_missing';
    if (!profileId) return 'kiss_profile_required';
    if (!capability) return reason;
    if (!capability.deployment?.runtime_identity || !hash(capability.deployment.profile_sha256) || !hash(capability.deployment.onnx_sha256)) return 'deployment_required';
    if (capability.profile?.id !== profileId) return 'kiss_profile_mismatch';
    if (capability.physical_execution !== true) return 'physical_execution_unavailable';
    return capability.reason || null;
  }

  /** Native completion is only trusted when the head motion receipt is settled. */
  function terminalFor(raw) {
    if (raw.state === 'completed') {
      const motion = raw.beats?.find(beat => beat.beat_id === 'b1')?.motion;
      return motion?.state === 'settled'
        && Number.isFinite(motion.arrived_ms) && Number.isFinite(motion.settled_ms)
        && motion.arrived_ms >= 0 && motion.settled_ms >= motion.arrived_ms
        ? 'completed'
        : 'abnormal';
    }
    if (raw.state === 'failed') return 'failed';
    if (raw.state === 'interrupted') return 'interrupted';
    if (raw.state === 'preempted') return 'preempted';
    if (raw.state === 'cancelled') return 'stopped';
    if (raw.state === 'stop_unconfirmed' || raw.state === 'audio_stop_unconfirmed') return 'abnormal';
    return null;
  }

  function matches(task, raw) {
    return task && raw && typeof raw === 'object' && !raw.error
      && raw.score_id === task.scoreId && raw.request_id === task.callId && raw.turn_id === task.turnId
      && sameDeployment(raw.deployment, task.deployment) && raw.physical === true;
  }

  function stopTracking(task) {
    tracked.delete(task.scoreId);
    if (tracked.size === 0) stopPolling();
  }

  function observe(task, raw) {
    // A late status response must not resurrect a task that stop/close already removed.
    if (!tracked.has(task.scoreId) || !matches(task, raw)) return false;
    const motion = raw.beats?.find(beat => beat.beat_id === 'b1')?.motion;
    if (['running', 'returning', 'stopping', 'settled'].includes(motion?.state)
      && typeof motion.task_id === 'string' && motion.task_id.length > 0
      && Number.isFinite(motion.dispatched_ms) && motion.dispatched_ms >= 0) {
      publish(task, 'started');
    }
    const transition = terminalFor(raw);
    if (transition) {
      publish(task, transition);
      stopTracking(task);
    }
    return true;
  }

  async function poll() {
    // One private loop: an in-flight status request never overlaps the next tick.
    if (polling || stopped) return;
    polling = true;
    try {
      for (const task of [...tracked.values()]) {
        if (stopped || !tracked.has(task.scoreId)) continue;
        try {
          const raw = await json('/api/performance', { action: 'status', score_id: task.scoreId });
          if (!observe(task, raw)) throw new Error('kiss_receipt_identity_mismatch');
          task.failures = 0;
        } catch {
          if (stopped || !tracked.has(task.scoreId)) continue;
          task.failures += 1;
          if (task.failures >= MAX_POLL_FAILURES) {
            publish(task, 'abnormal');
            stopTracking(task);
          }
        }
      }
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (timer || stopped) return;
    timer = setInterval(() => { void poll(); }, intervalMs);
    timer.unref?.();
  }

  function stopPolling() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function track(task) {
    tracked.set(task.scoreId, task);
    while (tracked.size > MAX_TRACKED) {
      const oldest = tracked.values().next().value;
      publish(oldest, 'abnormal');
      tracked.delete(oldest.scoreId);
    }
    startPolling();
  }

  return {
    deviceId,
    deviceType: 'microduck',
    simulated: false,

    async start() {
      stopped = false;
      if (physical && owners.has(base)) throw new Error('kiss_device_already_owned');
      if (physical) { owners.add(base); owned = true; }
      if (!physical || !token || !profileId) return;
      try { capability = await json('/api/performance/capability'); reason = null; }
      catch (error) { reason = error.message; }
    },

    describe() {
      const why = unavailable();
      return {
        deviceId,
        deviceType: 'microduck',
        simulated: false,
        actions: [
          { name: 'play_motion', parameters: { name: [skill] } },
          { name: 'stop' },
        ],
        ...(why ? { unavailableReason: why } : {}),
      };
    },

    async dispatch(action, args = {}, ctx = {}) {
      if (action === 'play_motion') {
        if (args.name !== skill) return { accepted: false, reason: 'unsupported_action' };
        if (!stopped && physical && token && profileId) {
          // A new intent checks readiness once; a startup snapshot can be transient.
          try { capability = await json('/api/performance/capability'); reason = null; }
          catch (error) { capability = null; reason = error.message; }
        }
        const why = unavailable();
        if (why) return { accepted: false, reason: why };
        const callId = ctx.callId;
        const turnId = ctx.turnId ?? ctx.callId;
        if (![callId, turnId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id))) {
          return { accepted: false, reason: 'invalid_runtime_call_id' };
        }
        let raw;
        try {
          raw = await json('/api/performance', { action: 'start', score: {
            schema: 'microduck.score/v1', request_id: callId, turn_id: turnId, mode: 'physical',
            deployment: { ...capability.deployment },
            beats: [{ beat_id: 'b1', motion: { skill, profile_id: capability.profile.id, at_ms: 0 } }],
          } });
        } catch (error) {
          return { accepted: false, reason: error?.message === 'kiss_http_409' ? 'kiss_busy' : 'device_unreachable' };
        }
        // An explicit refusal is safe; an ambiguous or mismatched receipt never becomes accepted.
        if (raw.error) return { accepted: false, reason: String(raw.error).slice(0, 120) };
        if (raw.request_id !== callId || raw.turn_id !== turnId || !sameDeployment(raw.deployment, capability.deployment)) {
          return { accepted: false, reason: 'kiss_receipt_identity_mismatch' };
        }
        if (raw.physical !== true) return { accepted: false, reason: 'physical_receipt_required' };
        if (typeof raw.score_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(raw.score_id)) {
          return { accepted: false, reason: 'task_id_mismatch' };
        }
        if (stopped) return { accepted: false, reason: 'adapter_stopped' };
        const task = { scoreId: raw.score_id, callId, turnId, skill, deployment: { ...raw.deployment }, lastTransition: null, failures: 0 };
        track(task);
        observe(task, raw); // A very fast native completion is still reported as an event, not a tool result.
        return { accepted: true, taskId: raw.score_id, simulated: false };
      }

      if (action === 'stop') {
        if (stopped) return { accepted: false, reason: 'adapter_stopped' };
        const targets = typeof args.taskId === 'string'
          ? [...tracked.values()].filter(task => task.scoreId === args.taskId)
          : [...tracked.values()];
        if (!targets.length) return { accepted: false, reason: 'task_not_tracked' };
        let acceptedTask = null;
        for (const task of targets) {
          try {
            const raw = await json('/api/performance', { action: 'cancel', score_id: task.scoreId });
            if (!matches(task, raw)) continue;
            acceptedTask = task;
            observe(task, raw);
          } catch {
            // The stop intent is not retried; a later event or silence is the native answer.
          }
        }
        return acceptedTask
          ? { accepted: true, taskId: acceptedTask.scoreId, simulated: false }
          : { accepted: false, reason: 'stop_not_accepted' };
      }

      return { accepted: false, reason: 'unsupported_action' };
    },

    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },

    async close() {
      stopped = true;
      stopPolling();
      tracked.clear();
      subscribers.clear();
      if (owned) { owners.delete(base); owned = false; }
    },
  };
}

function announcementFor(transition) {
  return {
    completed: '已完成',
    interrupted: '被中断',
    stopped: '已停止',
    failed: '执行失败',
    abnormal: '状态异常',
    preempted: '已被抢占',
  }[transition] || transition;
}

export const createDeviceAdapter = createKissAdapter;
