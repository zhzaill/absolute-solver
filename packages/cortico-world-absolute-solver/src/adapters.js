/** Host-only adapter registry: assembly, intent dispatch and native event subscription. */
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeDeviceDescriptor } from 'absolute-solver-core/devices';

const TRANSITIONS = new Set(['started', 'completed', 'interrupted', 'failed', 'abnormal', 'preempted', 'stopped']);
const RESULT_CACHE_LIMIT = 128;
const RESULT_TTL_MS = 60_000;
const ID = /^[A-Za-z0-9._:@/-]{1,128}$/;

export function validateAdapterModules(value = []) {
  if (!Array.isArray(value) || value.length > 16) throw new Error('adapterModules must be an array of at most 16 modules');
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid adapter module');
    if (Object.keys(item).some(key => !['module', 'exportName', 'options'].includes(key))) throw new Error('unknown adapter module field');
    const specifier = item.module;
    if (typeof specifier !== 'string' || !specifier.trim() || specifier !== specifier.trim()) throw new Error('adapter module is required');
    if (specifier.startsWith('\\\\') || specifier.startsWith('//')) throw new Error('adapter module must be local');
    if (!isAbsolute(specifier) && !specifier.startsWith('file:') &&
        (!/^(?:@[a-z0-9_-][a-z0-9_.-]*\/)?[a-z0-9_-][a-z0-9_.-]*(?:\/[a-zA-Z0-9_.-]+)*$/.test(specifier) || specifier.split('/').includes('..'))) {
      throw new Error('adapter module must be an installed package or an absolute local module');
    }
    if (specifier.startsWith('file:')) {
      const url = new URL(specifier);
      if (url.hostname || url.search || url.hash) throw new Error('adapter file URL must be local without query or fragment');
    }
    if (item.exportName !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item.exportName)) throw new Error('invalid adapter factory export');
    if (item.options !== undefined && (!item.options || typeof item.options !== 'object' || Array.isArray(item.options))) throw new Error('invalid adapter options');
  }
  return value;
}

export class DeviceAdapterRegistry {
  constructor({ fact = () => {}, emit = () => {}, announce = () => {}, resultTtlMs = RESULT_TTL_MS } = {}) {
    this.adapters = new Map();
    this.registering = new Set();
    this.pendingRegistrations = new Set();
    this.stopping = null;
    this.fact = fact;
    this.emit = emit; // Synchronous semantic sink; must never await.
    this.announce = announce;
    const ttl = Number(resultTtlMs);
    this.resultTtlMs = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 60 * 60_000) : RESULT_TTL_MS;
    this.results = new Map();
    this.closed = false;
  }

  register(adapter) {
    const pending = this.registerOne(adapter);
    this.pendingRegistrations.add(pending);
    pending.then(() => this.pendingRegistrations.delete(pending), () => this.pendingRegistrations.delete(pending));
    return pending;
  }

  async registerOne(adapter) {
    if (this.closed) throw new Error('adapter registry is closed');
    if (!adapter || typeof adapter.describe !== 'function' || typeof adapter.dispatch !== 'function'
        || typeof adapter.subscribe !== 'function' || typeof adapter.close !== 'function') {
      throw new Error('invalid device adapter');
    }
    // Identify before starting so a duplicate cannot acquire a second execution chain.
    const before = normalizeDeviceDescriptor(await adapter.describe());
    if (this.closed) throw new Error('adapter registry is closed');
    if (this.adapters.has(before.deviceId) || this.registering.has(before.deviceId)) throw new Error(`device already registered: ${before.deviceId}`);
    this.registering.add(before.deviceId);
    try {
      await adapter.start?.();
      const descriptor = normalizeDeviceDescriptor(await adapter.describe());
      if (this.closed) throw new Error('adapter registry is closed');
      if (descriptor.deviceId !== before.deviceId || this.adapters.has(descriptor.deviceId)) throw new Error('adapter identity changed or duplicated');
      const entry = { adapter, descriptor, unsubscribe: null };
      const unsubscribe = adapter.subscribe(this.#makeEmit(entry));
      if (typeof unsubscribe !== 'function') throw new Error('adapter subscribe must return unsubscribe');
      entry.unsubscribe = unsubscribe;
      this.adapters.set(descriptor.deviceId, entry);
      this.fact('adapter.registered', { deviceId: descriptor.deviceId, deviceType: descriptor.deviceType, adapterVersion: descriptor.adapterVersion });
      return descriptor;
    } catch (error) {
      this.adapters.delete(before.deviceId);
      try { await adapter.close(); } catch {
        // Retain the owner so a later stop can retry the release.
        this.adapters.set(before.deviceId, { adapter, descriptor: before, unsubscribe: null });
      }
      throw error;
    } finally {
      this.registering.delete(before.deviceId);
    }
  }

  #makeEmit(entry) {
    return payload => {
      if (this.closed || !payload || typeof payload !== 'object') return;
      const transition = payload.transition;
      if (!TRANSITIONS.has(transition)) return;
      const taskId = typeof payload.taskId === 'string' && ID.test(payload.taskId) ? payload.taskId : null;
      const callId = typeof payload.callId === 'string' ? payload.callId.slice(0, 128) : null;
      const text = typeof payload.text === 'string' && payload.text
        ? payload.text.slice(0, 240)
        : `${entry.descriptor.deviceId} ${transition}`;
      this.emit({
        type: 'absolute-solver.robot-event',
        ts: new Date().toISOString(),
        origin: 'internal',
        source: 'absolute-solver',
        text,
        meta: {
          channel: 'robot.semantic',
          transition,
          deviceId: entry.descriptor.deviceId,
          taskId,
          callId,
          simulated: payload.simulated === true || entry.descriptor.simulated === true,
        },
      });
      if (typeof payload.announcement === 'string' && payload.announcement) {
        this.announce({
          deviceId: entry.descriptor.deviceId,
          transition,
          taskId,
          text: payload.announcement.slice(0, 240),
        });
      }
    };
  }

  async load(modules = []) {
    for (const item of validateAdapterModules(modules)) {
      const specifier = isAbsolute(item.module) ? pathToFileURL(item.module).href : item.module;
      const exports = await import(specifier);
      const factory = exports[item.exportName || 'createDeviceAdapter'];
      if (typeof factory !== 'function') throw new Error(`adapter factory export unavailable: ${item.exportName || 'createDeviceAdapter'}`);
      await this.register(await factory(item.options || {}));
    }
  }

  async list() {
    return Promise.all([...this.adapters.values()].map(async entry => normalizeDeviceDescriptor(await entry.adapter.describe())));
  }

  /** The single active adapter's normalized descriptor, or null when offline. */
  descriptor() {
    const entry = this.#current();
    return entry ? structuredClone(entry.descriptor) : null;
  }

  /**
   * Send one intent. Only the native `accepted` + task id is returned; the
   * result of the motion is never observed here. Concurrent identical callIds
   * dispatch once and share a bounded, short-lived receipt cache (not a task table).
   */
  async dispatch(action, args = {}, { callId, turnId } = {}) {
    if (this.closed) return { ok: false, accepted: false, state: 'rejected', reason: 'shutdown', action };
    const entry = this.#current();
    if (!entry) return { ok: false, accepted: false, state: 'rejected', reason: 'device_not_registered', action };
    if (typeof action !== 'string' || !entry.descriptor.actions.some(item => item.name === action)) {
      return { ok: false, accepted: false, state: 'rejected', reason: 'unsupported_action', action };
    }
    const key = typeof callId === 'string' && callId ? callId : randomUUID();
    this.#pruneResults();
    const cached = this.results.get(key);
    if (cached) {
      // A completed receipt is only a short-lived duplicate guard, not task state.
      if (cached.expiresAt !== undefined && cached.expiresAt <= Date.now()) this.results.delete(key);
      else return cached.promise ? structuredClone(await cached.promise) : structuredClone(cached.result);
    }
    const promise = (async () => {
      try {
        const raw = await entry.adapter.dispatch(action, args && typeof args === 'object' ? args : {}, { callId: key, turnId });
        if (raw && raw.accepted === false) {
          return { ok: false, accepted: false, state: 'rejected', action, callId: key,
            reason: typeof raw.reason === 'string' ? raw.reason : 'not_accepted' };
        }
        if (!raw || raw.accepted !== true) {
          this.fact('adapter.dispatch_unknown', { deviceId: entry.descriptor.deviceId, action, callId: key });
          return { ok: false, accepted: false, state: 'unknown', action, callId: key, reason: 'not_accepted' };
        }
        const taskId = raw.taskId === undefined || raw.taskId === null ? null : raw.taskId;
        if (taskId === null ? action !== 'stop' : (typeof taskId !== 'string' || !ID.test(taskId))) {
          this.fact('adapter.dispatch_unknown', { deviceId: entry.descriptor.deviceId, action, callId: key });
          return { ok: false, accepted: false, state: 'unknown', action, callId: key, reason: 'not_accepted' };
        }
        return { ok: true, accepted: true, state: 'accepted', action, callId: key,
          taskId, simulated: entry.descriptor.simulated };
      } catch (error) {
        this.fact('adapter.dispatch_failed', { deviceId: entry.descriptor.deviceId, action, callId: key, reason: 'dispatch_failed' });
        return { ok: false, accepted: false, state: 'unknown', action, callId: key,
          reason: error instanceof Error ? error.message : 'dispatch_failed' };
      }
    })();
    this.#remember(key, { promise });
    const result = await promise;
    this.#remember(key, { result, expiresAt: Date.now() + this.resultTtlMs });
    return structuredClone(result);
  }

  #remember(key, value) {
    this.results.set(key, value);
    while (this.results.size > RESULT_CACHE_LIMIT) {
      const oldest = this.results.keys().next().value;
      this.results.delete(oldest);
    }
  }

  #pruneResults() {
    const now = Date.now();
    for (const [key, value] of this.results) {
      if (value.expiresAt !== undefined && value.expiresAt <= now) this.results.delete(key);
    }
  }

  #current() {
    return this.adapters.values().next().value || null;
  }

  stop() {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.stopping = (async () => {
      await Promise.allSettled([...this.pendingRegistrations]);
      const entries = [...this.adapters.entries()];
      const failures = [];
      for (const [deviceId, entry] of entries) {
        try { entry.unsubscribe?.(); } catch (error) { failures.push(error); }
        try {
          await entry.adapter.close();
          this.adapters.delete(deviceId);
        } catch (error) {
          failures.push(error);
        }
      }
      this.results.clear();
      if (failures.length) throw new AggregateError(failures, 'adapter cleanup failed');
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }
}
