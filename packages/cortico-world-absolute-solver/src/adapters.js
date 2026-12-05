/** Host-only adapter registry. No robot fields are added to wire-v1. */
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DeviceRequestBroker, normalizeDeviceDescriptor } from 'absolute-solver-core/devices';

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
  constructor({ fact = () => {}, consumeApproval, onResult = () => {} } = {}) {
    this.adapters = new Map();
    this.registering = new Set();
    this.pendingRegistrations = new Set();
    this.stopping = null;
    this.fact = fact;
    this.onResult = onResult;
    this.closed = false;
    this.broker = new DeviceRequestBroker({
      resolveAdapter: id => this.adapters.get(id), consumeApproval, fact,
    });
  }

  register(adapter) {
    const pending = this.registerOne(adapter);
    this.pendingRegistrations.add(pending);
    pending.then(() => this.pendingRegistrations.delete(pending), () => this.pendingRegistrations.delete(pending));
    return pending;
  }

  async registerOne(adapter) {
    if (this.closed) throw new Error('adapter registry is closed');
    if (!adapter || typeof adapter.describe !== 'function' || typeof adapter.invoke !== 'function') throw new Error('invalid device adapter');
    // Identify before starting so a duplicate cannot acquire a second execution chain.
    const before = normalizeDeviceDescriptor(await adapter.describe());
    if (this.closed) throw new Error('adapter registry is closed');
    if (this.adapters.has(before.deviceId) || this.registering.has(before.deviceId)) throw new Error(`device already registered: ${before.deviceId}`);
    this.registering.add(before.deviceId);
    let startAttempted = false;
    try {
      startAttempted = true;
      await adapter.start?.();
      const descriptor = normalizeDeviceDescriptor(await adapter.describe());
      if (this.closed) throw new Error('adapter registry is closed');
      if (descriptor.deviceId !== before.deviceId || this.adapters.has(descriptor.deviceId)) throw new Error('adapter identity changed or duplicated');
      this.adapters.set(descriptor.deviceId, adapter);
      this.fact('adapter.registered', { deviceId: descriptor.deviceId, deviceType: descriptor.deviceType, adapterVersion: descriptor.adapterVersion });
      return descriptor;
    } catch (error) {
      this.adapters.delete(before.deviceId);
      if (startAttempted) {
        try { if (adapter.stop) await adapter.stop(); else await adapter.close?.(); }
        catch { this.adapters.set(before.deviceId, adapter); /* Retain for stop/retry. */ }
      }
      throw error;
    } finally {
      this.registering.delete(before.deviceId);
    }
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
    return Promise.all([...this.adapters.keys()].map(id => this.broker.describe(id)));
  }

  async result(operation, request) {
    const result = await this.broker[operation](request);
    await this.onResult(result);
    return result;
  }

  async observe(request) {
    const result = await this.broker.observe(request);
    await this.onResult(result);
    return result;
  }

  stop() {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.broker.close();
    this.stopping = (async () => {
      await Promise.allSettled([...this.pendingRegistrations]);
      const entries = [...this.adapters.entries()];
      const outcomes = await Promise.allSettled(entries.map(([, adapter]) => Promise.resolve().then(() => adapter.stop ? adapter.stop() : adapter.close?.())));
      const failures = [];
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'fulfilled') this.adapters.delete(entries[index][0]);
        else failures.push(outcome.reason);
      });
      if (failures.length) throw new AggregateError(failures, 'adapter cleanup failed');
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }
}
