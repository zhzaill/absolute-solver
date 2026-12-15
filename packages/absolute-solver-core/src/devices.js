/**
 * Device descriptor contract and the single bounded semantic-event primitive.
 *
 * This module deliberately owns no task truth, executor queue, status or cancel.
 * An adapter describes intent-level actions and dispatches; the native robot
 * runtime owns execution. Events flow out through a bounded queue and are
 * allowed to be dropped so a slow consumer never back-pressures the machine.
 */

const ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const ACTION_FIELDS = new Set(['name', 'parameters']);
const PARAMETER_FIELDS = new Set(['name']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => structuredClone(value);

function identifier(value, name) {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error(`invalid_${name}`);
  return value;
}

/** Names must be non-empty strings; the shape is an array or `{ enum: [...] }`. */
function motionNames(parameters) {
  const value = parameters?.name;
  const list = Array.isArray(value) ? value : value?.enum;
  if (list === undefined) throw new Error('invalid_action_parameters');
  if (!Array.isArray(list) || list.length === 0 || list.length > 64) throw new Error('invalid_action_parameters');
  const seen = new Set();
  for (const name of list) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 128) throw new Error('invalid_action_parameter_name');
    if (seen.has(name)) throw new Error('duplicate_action_parameter');
    seen.add(name);
  }
  return [...list];
}

/**
 * Validate a device descriptor down to intent-level actions.
 * Reject executor/joint/control fields outright: they belong to the native
 * runtime and must never reach the LLM tool surface.
 */
export function normalizeDeviceDescriptor(input) {
  if (!object(input)) throw new Error('invalid_device_descriptor');
  identifier(input.deviceId, 'device_id');
  identifier(input.deviceType, 'device_type');
  if (typeof input.simulated !== 'boolean') throw new Error('simulation_marker_required');
  if (!Array.isArray(input.actions)) throw new Error('actions_required');
  const actions = [];
  const names = new Set();
  for (const action of input.actions) {
    if (!object(action)) throw new Error('invalid_action');
    for (const key of Object.keys(action)) {
      if (!ACTION_FIELDS.has(key)) throw new Error(`invalid_action_field:${key}`);
    }
    identifier(action.name, 'action');
    if (names.has(action.name)) throw new Error('duplicate_action');
    names.add(action.name);
    const parameters = action.parameters === undefined ? undefined : (() => {
      if (!object(action.parameters)) throw new Error('invalid_action_parameters');
      for (const key of Object.keys(action.parameters)) {
        if (!PARAMETER_FIELDS.has(key)) throw new Error(`invalid_action_parameter:${key}`);
      }
      return { name: motionNames(action.parameters) };
    })();
    actions.push(parameters ? { name: action.name, parameters } : { name: action.name });
  }
  return { ...clone(input), actions };
}

/**
 * Bounded, rate-limited, at-most-one-in-flight semantic event queue.
 *
 * `offer()` is synchronous and never awaits the consumer. When the queue is
 * full the oldest item is dropped and counted. `close()` discards pending items
 * without draining: there is no "wait for everything before shutdown".
 */
export class BoundedSemanticEventQueue {
  constructor({ capacity = 64, intervalMs = 100, deliver = async () => {}, onDrop = () => {} } = {}) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256) throw new Error('invalid_event_queue_capacity');
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 1000) throw new Error('invalid_event_queue_interval');
    if (typeof deliver !== 'function') throw new Error('invalid_event_deliver');
    if (typeof onDrop !== 'function') throw new Error('invalid_event_drop_handler');
    this.capacity = capacity;
    this.intervalMs = intervalMs;
    this.deliver = deliver;
    this.onDrop = onDrop;
    this.items = [];
    this.dropped = 0;
    this.delivered = 0;
    this.closed = false;
    this.timer = null;
    this.inFlight = false;
  }

  get length() {
    return this.items.length;
  }

  stats() {
    return {
      capacity: this.capacity,
      intervalMs: this.intervalMs,
      pending: this.items.length,
      dropped: this.dropped,
      delivered: this.delivered,
      inFlight: this.inFlight,
      closed: this.closed,
    };
  }

  /** Synchronous. Returns false only when the queue is already closed. */
  offer(event) {
    if (this.closed) {
      this.#drop('closed', event);
      return false;
    }
    this.items.push(event);
    if (this.items.length > this.capacity) {
      const removed = this.items.shift();
      this.#drop('overflow', removed);
    }
    this.#schedule();
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.items;
    this.items = [];
    for (const event of pending) this.#drop('closed', event);
  }

  #schedule() {
    if (this.timer || this.inFlight || this.closed || this.items.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#drain();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  #drain() {
    if (this.closed || this.inFlight) return;
    const event = this.items.shift();
    if (event === undefined) return;
    this.inFlight = true;
    Promise.resolve()
      .then(() => this.deliver(event))
      .then(() => { this.delivered += 1; }, () => { /* Delivery failure is a fact, never a retry. */ })
      .finally(() => {
        this.inFlight = false;
        this.#schedule();
      });
  }

  #drop(reason, event) {
    this.dropped += 1;
    try {
      this.onDrop({ reason, dropped: this.dropped, capacity: this.capacity, event });
    } catch {
      // Audit cannot take the machine loop down.
    }
  }
}
