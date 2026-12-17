/**
 * Remote World client SDK (protocol v0) over the global WebSocket (Node >= 22).
 * Zero runtime dependencies; JSON text frames only; browser/Edge compatible.
 */
import { RemoteWorldError } from './types.js';
import type {
  PushEventReceipt,
  RemoteBlobInput,
  RemoteEventListener,
  RemoteEventFilter,
  RemoteSubscribeOptions,
  RemoteToolCallContext,
  RemoteToolHandler,
  RemoteToolResult,
  RemoteWorldClientOptions,
  RemoteWorldEvent,
  RemoteWorldEventInput,
  Subscription,
} from './types.js';

export const PROTOCOL_VERSION = 1;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const TOOL_NAME_RE = /^[a-zA-Z0-9_]+$/;
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 4000;
const MAX_ID_LENGTH = 200;
const MAX_CACHED_TOOL_CALLS = 512;
const MAX_CANCELLED_CALL_IDS = 512;
const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 5000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

// Mirrors of the gateway blob/idempotency caps (validated client-side before sending).
const MAX_BLOBS_PER_MESSAGE = 8;
const MAX_BLOB_BYTES = 1024 * 1024;
const MAX_BLOBS_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_MIME_LENGTH = 200;
const MAX_BLOB_NAME_LENGTH = 200;
const MAX_BLOB_FALLBACK_CHARS = 4000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 120;
const MIME_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

interface ToolRegistration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: RemoteToolHandler;
}

/** Wire blob shape: `{ mime, dataBase64, name?, fallbackText? }`. */
interface WireBlob {
  mime: string;
  dataBase64: string;
  name?: string;
  fallbackText?: string;
}

interface ToolResultPayload {
  type: 'tool_result';
  id: string;
  ok: boolean;
  text?: string;
  error?: string;
  blobs?: WireBlob[];
}

interface ToolCallEntry {
  id: string;
  promise: Promise<ToolResultPayload>;
  result?: ToolResultPayload;
  /** True while a finished result still has to be sent after a reconnect. */
  pendingSend: boolean;
  /** True once a gateway `tool_cancel` arrived for this call. */
  cancelled: boolean;
  controller: AbortController;
}

interface HandshakeState {
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PushPending {
  resolve: (receipt: PushEventReceipt) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SubscribePending {
  state: SubscriptionState;
  resolve: (subscription: Subscription) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class SubscriptionState implements Subscription {
  lastAckedCursor: number | undefined;
  closed = false;
  chain: Promise<void> = Promise.resolve();

  constructor(
    readonly id: string,
    readonly onEvent: RemoteEventListener,
    readonly filter: RemoteEventFilter | undefined,
    initialCursor: number | undefined,
    private readonly onClose: () => void,
  ) {
    // Before the first batch is acknowledged, the requested cursor is the resume point.
    this.lastAckedCursor = initialCursor;
  }

  close(): void {
    this.onClose();
  }

  subscribeMessage(): Record<string, unknown> {
    return {
      type: 'subscribe',
      id: this.id,
      ...(this.lastAckedCursor !== undefined ? { cursor: this.lastAckedCursor } : {}),
      ...(this.filter !== undefined ? { filter: this.filter } : {}),
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Encode raw bytes to standard padded base64 without runtime dependencies. */
function bytesToBase64(bytes: Uint8Array): string {
  const nodeBuffer = (globalThis as {
    Buffer?: { from(input: Uint8Array): { toString(encoding: string): string } };
  }).Buffer;
  if (nodeBuffer) return nodeBuffer.from(bytes).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
    let part = '';
    for (let index = 0; index < slice.length; index += 1) part += String.fromCharCode(slice[index]);
    binary += part;
  }
  return globalThis.btoa(binary);
}

/** Strict-enough base64 check; returns decoded byte length or null when invalid. */
function base64DecodedLength(value: unknown): number | null {
  if (typeof value !== 'string' || value.length % 4 !== 0) return null;
  if (!BASE64_RE.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * Validate caller-supplied blobs (`{ mime, name?, fallbackText?, dataBase64 | bytes }`)
 * and encode them to the wire shape. Throws RemoteWorldError('bad_message', …)
 * before anything is sent when invalid or over the caps.
 */
function normalizeBlobs(rawBlobs: unknown, field: string): WireBlob[] | undefined {
  if (rawBlobs === undefined) return undefined;
  if (!Array.isArray(rawBlobs)) {
    throw new RemoteWorldError('bad_message', `${field} must be an array of at most ${MAX_BLOBS_PER_MESSAGE} blobs`);
  }
  if (rawBlobs.length > MAX_BLOBS_PER_MESSAGE) {
    throw new RemoteWorldError('bad_message', `${field} supports at most ${MAX_BLOBS_PER_MESSAGE} blobs`);
  }
  const out: WireBlob[] = [];
  let total = 0;
  for (const [index, raw] of rawBlobs.entries()) {
    const path = `${field}[${index}]`;
    if (!isPlainObject(raw)) throw new RemoteWorldError('bad_message', `${path} must be an object`);
    for (const key of Object.keys(raw)) {
      if (key !== 'mime' && key !== 'dataBase64' && key !== 'bytes' && key !== 'name' && key !== 'fallbackText') {
        throw new RemoteWorldError('bad_message', `${path}.${key} is not a supported blob field`);
      }
    }
    const { mime, name, fallbackText, dataBase64, bytes } = raw;
    if (typeof mime !== 'string' || mime.length > MAX_BLOB_MIME_LENGTH || !MIME_RE.test(mime)) {
      throw new RemoteWorldError('bad_message', `${path}.mime must be a "type/subtype" string of at most ${MAX_BLOB_MIME_LENGTH} characters`);
    }
    if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > MAX_BLOB_NAME_LENGTH)) {
      throw new RemoteWorldError('bad_message', `${path}.name must be a non-empty string of at most ${MAX_BLOB_NAME_LENGTH} characters`);
    }
    if (fallbackText !== undefined && (typeof fallbackText !== 'string' || fallbackText.length === 0 || fallbackText.length > MAX_BLOB_FALLBACK_CHARS)) {
      throw new RemoteWorldError('bad_message', `${path}.fallbackText must be a non-empty string of at most ${MAX_BLOB_FALLBACK_CHARS} characters`);
    }
    const hasBase64 = dataBase64 !== undefined;
    const hasBytes = bytes !== undefined;
    if (hasBase64 === hasBytes) {
      throw new RemoteWorldError('bad_message', `${path} must provide exactly one of dataBase64 or bytes`);
    }
    let encoded: string;
    let size: number;
    if (hasBase64) {
      const decodedLength = base64DecodedLength(dataBase64);
      if (decodedLength === null) {
        throw new RemoteWorldError('bad_message', `${path}.dataBase64 is not valid base64`);
      }
      size = decodedLength;
      encoded = dataBase64 as string;
    } else {
      if (!(bytes instanceof Uint8Array)) {
        throw new RemoteWorldError('bad_message', `${path}.bytes must be a Uint8Array`);
      }
      size = bytes.byteLength;
      encoded = bytesToBase64(bytes);
    }
    if (size > MAX_BLOB_BYTES) {
      throw new RemoteWorldError('bad_message', `${path} exceeds ${MAX_BLOB_BYTES} bytes decoded`);
    }
    total += size;
    if (total > MAX_BLOBS_TOTAL_BYTES) {
      throw new RemoteWorldError('bad_message', `${field} exceeds ${MAX_BLOBS_TOTAL_BYTES} bytes decoded in total`);
    }
    out.push({
      mime,
      dataBase64: encoded,
      ...(name !== undefined ? { name } : {}),
      ...(fallbackText !== undefined ? { fallbackText } : {}),
    });
  }
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveNumber(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`options.${name} must be a positive finite number`);
  }
  return value;
}

/** Close a socket even if it is still connecting (browsers ignore close() while CONNECTING). */
function closeSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    if (ws.readyState === WS_CONNECTING) {
      ws.addEventListener('open', () => {
        try { ws.close(code, reason); } catch { /* already closed */ }
      }, { once: true });
      return;
    }
    if (ws.readyState !== WS_CLOSED) ws.close(code, reason);
  } catch {
    /* already closed or not closable */
  }
}

function waitForClose(ws: WebSocket, timeoutMs: number): Promise<void> {
  if (ws.readyState === WS_CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    ws.addEventListener('close', finish, { once: true });
  });
}

function decodeEvent(raw: unknown): RemoteWorldEvent | null {
  if (!isPlainObject(raw)) return null;
  const { cursor, type, source, ts, text, meta, tags } = raw;
  if (typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0) return null;
  if (typeof type !== 'string' || typeof source !== 'string' || typeof ts !== 'string' || typeof text !== 'string') return null;
  const event: RemoteWorldEvent = { cursor, type, source, ts, text };
  if (isPlainObject(meta)) event.meta = meta;
  if (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')) event.tags = tags as string[];
  return event;
}

function normalizeToolResult(id: string, value: RemoteToolResult): ToolResultPayload {
  if (typeof value === 'string') return { type: 'tool_result', id, ok: true, text: value };
  if (isPlainObject(value) && typeof value.text === 'string') {
    if (value.failed !== undefined && typeof value.failed !== 'boolean') {
      throw new RemoteWorldError('bad_message', 'Tool handler result "failed" must be a boolean');
    }
    if (value.failed === true) {
      return { type: 'tool_result', id, ok: false, error: value.text || 'Remote tool failed' };
    }
    const blobs = normalizeBlobs(value.blobs, 'tool result blobs');
    return {
      type: 'tool_result',
      id,
      ok: true,
      text: value.text,
      ...(blobs && blobs.length ? { blobs } : {}),
    };
  }
  throw new RemoteWorldError('bad_message', 'Tool handler must return a string or { text: string, blobs?, failed? }');
}

export class RemoteWorldClient {
  private readonly url: string;
  private readonly clientId: string;
  private readonly token: string;
  private readonly label: string | undefined;
  private readonly reconnectEnabled: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  private ws: WebSocket | null = null;
  private connectedFlag = false;
  private everConnected = false;
  private closed = false;
  private grantedScopes = new Set<string>();
  private protocol = 0;
  private handshake: HandshakeState | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private idCounter = 0;
  private idempotencyCounter = 0;
  private lastPingAtMs: number | null = null;

  private readonly tools = new Map<string, ToolRegistration>();
  private readonly toolCalls = new Map<string, ToolCallEntry>();
  /** Bounded FIFO of cancelled call ids; late duplicate tool_calls for them are ignored. */
  private readonly cancelledCallIds = new Set<string>();
  private readonly pushPending = new Map<string, PushPending>();
  private readonly pendingSubscriptions = new Map<string, SubscribePending>();
  private readonly subscriptions = new Map<string, SubscriptionState>();

  /** Most recent protocol-level error seen by the client (diagnostics only). */
  lastError: RemoteWorldError | null = null;

  constructor(options: RemoteWorldClientOptions) {
    if (!isPlainObject(options)) throw new TypeError('RemoteWorldClient options must be an object');
    const { url, clientId, token, label, reconnect, reconnectBaseMs, reconnectMaxMs, connectTimeoutMs } = options;
    if (typeof url !== 'string' || url.length === 0) throw new TypeError('options.url must be a non-empty string');
    if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > MAX_TOOL_NAME_LENGTH || !TOOL_NAME_RE.test(clientId)) {
      throw new TypeError('options.clientId must match ^[a-zA-Z0-9_]+$ and be at most 64 characters');
    }
    if (typeof token !== 'string' || token.length === 0) throw new TypeError('options.token must be a non-empty string');
    if (label !== undefined && (typeof label !== 'string' || label.length > 120)) {
      throw new TypeError('options.label must be a string of at most 120 characters');
    }
    if (reconnect !== undefined && typeof reconnect !== 'boolean') throw new TypeError('options.reconnect must be a boolean');

    this.url = url;
    this.clientId = clientId;
    this.token = token;
    this.label = label;
    this.reconnectEnabled = reconnect !== false;
    this.reconnectBaseMs = positiveNumber(reconnectBaseMs, DEFAULT_RECONNECT_BASE_MS, 'reconnectBaseMs');
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, positiveNumber(reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS, 'reconnectMaxMs'));
    this.connectTimeoutMs = positiveNumber(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 'connectTimeoutMs');
    this.requestTimeoutMs = this.connectTimeoutMs;
  }

  /** True while the socket is open and the gateway accepted `hello` with `welcome`. */
  get connected(): boolean {
    return this.connectedFlag;
  }

  /** Scopes granted by the gateway in the most recent welcome. */
  get scopes(): readonly string[] {
    return [...this.grantedScopes];
  }

  /** Negotiated protocol version (0 until connected). */
  get negotiatedProtocol(): number {
    return this.protocol;
  }

  /** Number of reconnect timers currently scheduled/attempted since the last welcome. */
  get reconnectAttempts(): number {
    return this.reconnectAttempt;
  }

  /** Epoch ms of the last heartbeat `ping` answered by this client, or null. */
  get lastPingAt(): number | null {
    return this.lastPingAtMs;
  }

  // ── Tools ──────────────────────────────────────────────────────────

  /** Register a tool that is advertised in `hello`. Must be called before connect(). */
  tool(name: string, description: string, parameters: Record<string, unknown>, handler: RemoteToolHandler): this {
    if (typeof name !== 'string' || name.length > MAX_TOOL_NAME_LENGTH || !TOOL_NAME_RE.test(name)) {
      throw new TypeError('tool name must match ^[a-zA-Z0-9_]+$ and be at most 64 characters');
    }
    if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
      throw new TypeError('tool description must be a string of at most 4000 characters');
    }
    if (!isPlainObject(parameters)) throw new TypeError('tool parameters must be a JSON Schema object');
    if (typeof handler !== 'function') throw new TypeError('tool handler must be a function');
    if (this.tools.has(name)) throw new Error(`Tool "${name}" is already registered`);
    if (this.ws !== null || this.connectedFlag) throw new Error('Tools must be registered before connect()');
    this.tools.set(name, { name, description, parameters, handler });
    return this;
  }

  // ── Connection lifecycle ───────────────────────────────────────────

  /** Open the WebSocket, send `hello`, and resolve when `welcome` arrives. */
  async connect(): Promise<void> {
    if (this.connectedFlag) return;
    if (this.connectPromise) return this.connectPromise;
    this.closed = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.everConnected = false;
    const promise = this.openAndHello();
    this.connectPromise = promise;
    try {
      await promise;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
    }
  }

  /**
   * Test/diagnostic hook: close the current socket without setting the
   * intentional-close flag, so auto-reconnect runs.
   */
  dropConnection(): void {
    const ws = this.ws;
    if (!ws) return;
    closeSocket(ws, 4000, 'client_drop');
  }

  /** Intentional close: stop reconnecting, reject in-flight requests, close the socket. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const state of this.subscriptions.values()) {
      state.closed = true;
      if (this.connectedFlag) this.sendRaw({ type: 'unsubscribe', id: state.id });
    }
    this.subscriptions.clear();
    const error = new RemoteWorldError('closed', 'Client closed');
    this.rejectInFlight(error);
    const hs = this.handshake;
    if (hs) {
      this.handshake = null;
      clearTimeout(hs.timer);
      hs.reject(error);
    }
    const ws = this.ws;
    if (ws) {
      closeSocket(ws, 1000, 'client_close');
      await waitForClose(ws, 500);
    }
    if (this.ws === ws) this.ws = null;
    this.connectedFlag = false;
    this.everConnected = false;
    this.grantedScopes = new Set();
    this.connectPromise = null;
  }

  private openAndHello(): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch {
        rejectPromise(new RemoteWorldError('connect_failed', `Invalid WebSocket URL: ${this.url}`));
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        this.failHandshake(ws, new RemoteWorldError('timeout', `Timed out waiting for welcome from ${this.url} after ${this.connectTimeoutMs} ms`));
      }, this.connectTimeoutMs);
      this.handshake = {
        ws,
        timer,
        resolve: () => {
          clearTimeout(timer);
          resolvePromise();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      };
      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        if (!this.sendOn(ws, this.helloMessage())) {
          this.failHandshake(ws, new RemoteWorldError('connect_failed', 'Failed to send hello'));
        }
      });
      ws.addEventListener('message', (event: MessageEvent) => {
        if (this.ws !== ws) return;
        this.handleMessage(ws, event.data);
      });
      ws.addEventListener('error', () => {
        // A close event follows in Node's WebSocket; the handshake timer covers stragglers.
      });
      ws.addEventListener('close', (event: CloseEvent) => {
        this.handleClose(ws, event.code, event.reason);
      });
    });
  }

  private helloMessage(): Record<string, unknown> {
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      clientId: this.clientId,
      token: this.token,
      ...(this.label !== undefined ? { label: this.label } : {}),
      tools: [...this.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters })),
    };
  }

  private failHandshake(ws: WebSocket, error: RemoteWorldError): void {
    const hs = this.handshake;
    if (hs && hs.ws === ws) {
      this.handshake = null;
      clearTimeout(hs.timer);
      closeSocket(ws, 1000, 'handshake_failed');
      hs.reject(error);
      return;
    }
    closeSocket(ws, 1000, 'handshake_failed');
  }

  private handleClose(ws: WebSocket, code: number, reason: string): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.connectedFlag = false;
    this.grantedScopes = new Set();
    const wsHandshake = this.handshake && this.handshake.ws === ws ? this.handshake : null;
    if (wsHandshake) {
      this.handshake = null;
      clearTimeout(wsHandshake.timer);
      wsHandshake.reject(new RemoteWorldError('connection_closed', `Connection closed before welcome (code ${code}${reason ? `: ${reason}` : ''})`));
    }
    this.rejectInFlight(new RemoteWorldError('disconnected', `Connection to ${this.url} was lost (code ${code})`));
    if (!this.closed && this.reconnectEnabled && this.everConnected) this.scheduleReconnect();
  }

  private rejectInFlight(error: RemoteWorldError): void {
    for (const [id, pending] of this.pushPending) {
      clearTimeout(pending.timer);
      this.pushPending.delete(id);
      pending.reject(error);
    }
    for (const [id, pending] of this.pendingSubscriptions) {
      clearTimeout(pending.timer);
      this.pendingSubscriptions.delete(id);
      pending.reject(error);
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.reconnectEnabled || !this.everConnected) return;
    if (this.reconnectTimer !== null || this.ws !== null) return;
    const attempt = this.reconnectAttempt++;
    const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(attempt, 20));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.ws !== null) return;
      this.openAndHello().catch(() => {
        // The close handler normally schedules the next attempt; cover synchronous failures.
        if (!this.closed && this.ws === null) this.scheduleReconnect();
      });
    }, delayMs);
  }

  // ── Outbound / inbound messaging ───────────────────────────────────

  private sendOn(ws: WebSocket, message: Record<string, unknown>): boolean {
    if (ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private sendRaw(message: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || !this.connectedFlag) return false;
    return this.sendOn(ws, message);
  }

  private newId(prefix: string): string {
    this.idCounter += 1;
    const random = Math.random().toString(36).slice(2, 8);
    return `${prefix}-${this.idCounter}-${random}`.slice(0, MAX_ID_LENGTH);
  }

  private handleMessage(ws: WebSocket, data: unknown): void {
    if (typeof data !== 'string') return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return; // malformed frames never crash the client
    }
    if (!isPlainObject(message) || typeof message.type !== 'string') return;
    switch (message.type) {
      case 'welcome':
        this.handleWelcome(ws, message);
        break;
      case 'error':
        this.handleError(ws, message);
        break;
      case 'tool_call':
        this.handleToolCall(message);
        break;
      case 'tool_cancel':
        this.handleToolCancel(message);
        break;
      case 'ping':
        this.handlePing(message);
        break;
      case 'event_batch':
        this.handleEventBatch(message);
        break;
      case 'ack':
        this.handleAck(message);
        break;
      default:
        break;
    }
  }

  private handleWelcome(ws: WebSocket, message: Record<string, unknown>): void {
    if (this.ws !== ws) return;
    if (!this.handshake || this.handshake.ws !== ws) return; // duplicate welcome
    if (message.protocol !== PROTOCOL_VERSION) {
      this.failHandshake(ws, new RemoteWorldError('unsupported_protocol', `Server protocol ${String(message.protocol)} is not supported`));
      return;
    }
    if (message.clientId !== this.clientId) {
      this.failHandshake(ws, new RemoteWorldError('bad_welcome', 'welcome.clientId does not match this client'));
      return;
    }
    const scopes = Array.isArray(message.scopes) ? message.scopes.filter((value): value is string => typeof value === 'string') : [];
    this.grantedScopes = new Set(scopes);
    this.protocol = PROTOCOL_VERSION;
    this.connectedFlag = true;
    this.everConnected = true;
    this.reconnectAttempt = 0;
    this.lastError = null;
    const hs = this.handshake;
    this.handshake = null;
    clearTimeout(hs.timer);
    this.onWelcomed();
    hs.resolve();
  }

  private handleError(ws: WebSocket, message: Record<string, unknown>): void {
    const code = typeof message.code === 'string' && message.code.length > 0 ? message.code : 'error';
    const text = typeof message.message === 'string' && message.message.length > 0 ? message.message : code;
    const error = new RemoteWorldError(code, text);
    this.lastError = error;
    const id = typeof message.id === 'string' && message.id.length > 0 ? message.id : null;
    if (id !== null) {
      const push = this.pushPending.get(id);
      if (push) {
        this.pushPending.delete(id);
        clearTimeout(push.timer);
        push.reject(error);
        return;
      }
      const pendingSub = this.pendingSubscriptions.get(id);
      if (pendingSub) {
        this.pendingSubscriptions.delete(id);
        clearTimeout(pendingSub.timer);
        pendingSub.reject(error);
        return;
      }
    }
    if (this.handshake && this.handshake.ws === ws) {
      // Fatal auth/protocol failures stop the auto-reconnect loop.
      if (code === 'unauthorized' || code === 'unsupported_protocol') this.everConnected = false;
      this.failHandshake(ws, error);
    }
  }

  private onWelcomed(): void {
    // Flush results that finished while the socket was down.
    for (const entry of this.toolCalls.values()) {
      if (entry.result && entry.pendingSend) this.sendToolResult(entry);
    }
    // Auto re-subscribe every active subscription from its last acknowledged cursor.
    for (const state of this.subscriptions.values()) {
      if (!state.closed) this.sendRaw(state.subscribeMessage());
    }
  }

  private handleAck(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string' || message.id.length === 0) return;
    const id = message.id;
    const ok = message.ok === true;
    const code = typeof message.code === 'string' && message.code.length > 0 ? message.code : 'error';
    const text = typeof message.error === 'string' && message.error.length > 0 ? message.error : code;

    const push = this.pushPending.get(id);
    if (push) {
      this.pushPending.delete(id);
      clearTimeout(push.timer);
      if (ok) {
        const cursor = typeof message.cursor === 'number' && Number.isInteger(message.cursor) && message.cursor >= 0 ? message.cursor : 0;
        push.resolve({ cursor });
      } else {
        push.reject(new RemoteWorldError(code, text));
      }
      return;
    }

    const pending = this.pendingSubscriptions.get(id);
    if (pending) {
      this.pendingSubscriptions.delete(id);
      clearTimeout(pending.timer);
      if (ok) {
        this.subscriptions.set(id, pending.state);
        pending.resolve(pending.state);
      } else {
        pending.state.closed = true;
        pending.reject(new RemoteWorldError(code, text));
      }
      return;
    }
    // Acks for ack/unsubscribe frames or unknown ids are ignored.
  }

  // ── Tool execution (dedupe by call id across reconnects) ───────────

  private handleToolCall(message: Record<string, unknown>): void {
    const id = typeof message.id === 'string' && message.id.length > 0 && message.id.length <= MAX_ID_LENGTH ? message.id : null;
    if (id === null) return;
    // A cancelled id stays remembered (bounded): a late duplicate tool_call is
    // ignored instead of re-executing side effects or sending a stale result.
    if (this.cancelledCallIds.has(id)) return;
    const existing = this.toolCalls.get(id);
    if (existing) {
      // Duplicate/resend: cached result if ready, never re-run the handler.
      if (!existing.cancelled && existing.result) this.sendToolResult(existing);
      return;
    }
    const toolName = typeof message.tool === 'string' ? message.tool : '';
    const args = isPlainObject(message.args) ? message.args : {};
    const controller = new AbortController();
    const ctx: RemoteToolCallContext = {
      callId: id,
      ...(typeof message.deadlineMs === 'number' ? { deadlineMs: message.deadlineMs } : {}),
      signal: controller.signal,
    };
    let promise: Promise<ToolResultPayload>;
    if (!this.tools.has(toolName)) {
      promise = Promise.resolve({
        type: 'tool_result',
        id,
        ok: false,
        error: `Unknown tool: ${toolName || '(missing)'}`,
      });
    } else {
      const registration = this.tools.get(toolName) as ToolRegistration;
      promise = Promise.resolve()
        .then(() => registration.handler(args, ctx))
        .then(
          (value) => {
            try {
              return normalizeToolResult(id, value);
            } catch (error) {
              return { type: 'tool_result', id, ok: false, error: errorMessage(error) } as ToolResultPayload;
            }
          },
          (error): ToolResultPayload => ({ type: 'tool_result', id, ok: false, error: errorMessage(error) }),
        );
    }
    const entry: ToolCallEntry = { id, promise, pendingSend: true, cancelled: false, controller };
    this.toolCalls.set(id, entry);
    void promise.then((payload) => {
      if (entry.cancelled) return; // cancelled: drop the late result, send nothing
      entry.result = payload;
      entry.pendingSend = true;
      this.sendToolResult(entry);
    });
    this.pruneToolCalls();
  }

  /**
   * Gateway cancelled a call (`timeout` | `aborted` | `shutdown`): abort the
   * handler's AbortSignal, drop any cached/outbox result, and remember the id
   * so a late duplicate `tool_call` is not executed.
   */
  private handleToolCancel(message: Record<string, unknown>): void {
    const id = typeof message.id === 'string' && message.id.length > 0 && message.id.length <= MAX_ID_LENGTH ? message.id : null;
    if (id === null) return;
    const reason = typeof message.reason === 'string' && message.reason.length > 0 ? message.reason.slice(0, 120) : 'cancelled';
    this.rememberCancelledCall(id);
    const entry = this.toolCalls.get(id);
    if (!entry) return;
    entry.cancelled = true;
    entry.result = undefined;
    entry.pendingSend = false;
    this.toolCalls.delete(id);
    try {
      entry.controller.abort(new RemoteWorldError('cancelled', `Tool call was cancelled by the gateway (${reason})`));
    } catch {
      /* ignore abort listener failures */
    }
  }

  private rememberCancelledCall(id: string): void {
    if (this.cancelledCallIds.has(id)) return;
    this.cancelledCallIds.add(id);
    while (this.cancelledCallIds.size > MAX_CANCELLED_CALL_IDS) {
      const oldest = this.cancelledCallIds.values().next().value;
      if (oldest === undefined) break;
      this.cancelledCallIds.delete(oldest);
    }
  }

  /** Reply `pong` with the same id to a gateway heartbeat `ping`. */
  private handlePing(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string' || message.id.length === 0 || message.id.length > MAX_ID_LENGTH) return;
    this.lastPingAtMs = Date.now();
    this.sendRaw({ type: 'pong', id: message.id });
  }

  private sendToolResult(entry: ToolCallEntry): void {
    if (entry.cancelled) return;
    const result = entry.result;
    if (!result) return;
    const wire: Record<string, unknown> = { type: 'tool_result', id: result.id, ok: result.ok };
    if (result.ok) {
      wire.text = result.text ?? '';
      if (result.blobs && result.blobs.length) wire.blobs = result.blobs;
    } else {
      wire.error = result.error ?? 'Tool failed';
    }
    if (this.sendRaw(wire)) entry.pendingSend = false;
    // If the send fails, the cached result stays pendingSend and is re-sent on reconnect.
  }

  private pruneToolCalls(): void {
    while (this.toolCalls.size > MAX_CACHED_TOOL_CALLS) {
      let removed = false;
      for (const [id, entry] of this.toolCalls) {
        if (entry.result) {
          this.toolCalls.delete(id);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }

  // ── push_event ─────────────────────────────────────────────────────

  /** Fresh idempotency key for callers that did not supply one (crypto.randomUUID when available). */
  private generateIdempotencyKey(): string {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
      try {
        const value = cryptoApi.randomUUID();
        if (typeof value === 'string' && value.length > 0 && value.length <= MAX_IDEMPOTENCY_KEY_LENGTH) return value;
      } catch {
        /* fall through to counter-based key */
      }
    }
    this.idempotencyCounter += 1;
    return `push-${this.idempotencyCounter}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`.slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);
  }

  /** Push an external event through the gateway; resolves with the stored cursor. */
  async pushEvent(event: RemoteWorldEventInput): Promise<PushEventReceipt> {
    if (!isPlainObject(event)) throw new RemoteWorldError('bad_message', 'event must be an object');
    if (typeof event.type !== 'string' || event.type.length === 0 || event.type.length > 200) {
      throw new RemoteWorldError('bad_message', 'event.type must be a non-empty string of at most 200 characters');
    }
    if (typeof event.text !== 'string') throw new RemoteWorldError('bad_message', 'event.text must be a string');
    if (event.meta !== undefined && !isPlainObject(event.meta)) {
      throw new RemoteWorldError('bad_message', 'event.meta must be a JSON object');
    }
    if (event.tags !== undefined && (!Array.isArray(event.tags) || event.tags.some((tag) => typeof tag !== 'string'))) {
      throw new RemoteWorldError('bad_message', 'event.tags must be an array of strings');
    }
    if (event.idempotencyKey !== undefined && (
      typeof event.idempotencyKey !== 'string'
      || event.idempotencyKey.length === 0
      || event.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    )) {
      throw new RemoteWorldError(
        'bad_message',
        `idempotencyKey must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      );
    }
    const blobs = normalizeBlobs(event.blobs, 'event.blobs');
    if (!this.connectedFlag) throw new RemoteWorldError('not_connected', 'connect() before pushEvent()');
    const id = this.newId('push');
    const idempotencyKey = event.idempotencyKey ?? this.generateIdempotencyKey();
    const payload: Record<string, unknown> = {
      type: 'push_event',
      id,
      idempotencyKey,
      event: {
        type: event.type,
        text: event.text,
        ...(event.meta !== undefined ? { meta: event.meta } : {}),
        ...(event.tags !== undefined ? { tags: event.tags } : {}),
        ...(blobs && blobs.length ? { blobs } : {}),
      },
    };
    return await new Promise<PushEventReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pushPending.get(id);
        if (!pending) return;
        this.pushPending.delete(id);
        pending.reject(new RemoteWorldError('timeout', `push_event was not acknowledged within ${this.requestTimeoutMs} ms`));
      }, this.requestTimeoutMs);
      this.pushPending.set(id, {
        resolve,
        reject,
        timer,
      });
      if (!this.sendRaw(payload)) {
        clearTimeout(timer);
        this.pushPending.delete(id);
        reject(new RemoteWorldError('disconnected', 'Connection closed before push_event could be sent'));
      }
    });
  }

  // ── subscribe ──────────────────────────────────────────────────────

  /**
   * Subscribe to events from the gateway. Resolves once the gateway grants the
   * subscription (ack), rejects with RemoteWorldError('forbidden') otherwise.
   * The subscription survives reconnects and resumes from lastAckedCursor.
   */
  async subscribe(options: RemoteSubscribeOptions, onEvent: RemoteEventListener): Promise<Subscription> {
    if (typeof onEvent !== 'function') throw new RemoteWorldError('bad_message', 'onEvent must be a function');
    const opts = options === undefined ? {} : options;
    if (!isPlainObject(opts)) throw new RemoteWorldError('bad_message', 'subscribe options must be an object');

    let cursor: number | undefined;
    if (opts.cursor !== undefined) {
      if (typeof opts.cursor !== 'number' || !Number.isInteger(opts.cursor) || opts.cursor < 0) {
        throw new RemoteWorldError('bad_message', 'subscribe cursor must be a non-negative integer');
      }
      cursor = opts.cursor;
    }
    let filter: RemoteEventFilter | undefined;
    if (opts.filter !== undefined) {
      if (!isPlainObject(opts.filter)) throw new RemoteWorldError('bad_message', 'subscribe filter must be an object');
      const { source, typePrefix } = opts.filter;
      if (source !== undefined && (typeof source !== 'string' || source.length === 0)) {
        throw new RemoteWorldError('bad_message', 'filter.source must be a non-empty string');
      }
      if (typePrefix !== undefined && typeof typePrefix !== 'string') {
        throw new RemoteWorldError('bad_message', 'filter.typePrefix must be a string');
      }
      filter = {
        ...(source !== undefined ? { source } : {}),
        ...(typePrefix !== undefined ? { typePrefix } : {}),
      };
    }
    if (!this.connectedFlag) throw new RemoteWorldError('not_connected', 'connect() before subscribe()');

    const id = this.newId('sub');
    const state = new SubscriptionState(id, onEvent, filter, cursor, () => { this.closeSubscription(id); });
    const message: Record<string, unknown> = { type: 'subscribe', id };
    if (cursor !== undefined) message.cursor = cursor;
    if (filter) message.filter = filter;

    return await new Promise<Subscription>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingSubscriptions.get(id);
        if (!pending) return;
        this.pendingSubscriptions.delete(id);
        pending.state.closed = true;
        pending.reject(new RemoteWorldError('timeout', `Subscription was not acknowledged within ${this.requestTimeoutMs} ms`));
      }, this.requestTimeoutMs);
      this.pendingSubscriptions.set(id, { state, resolve, reject, timer });
      if (!this.sendRaw(message)) {
        clearTimeout(timer);
        this.pendingSubscriptions.delete(id);
        state.closed = true;
        reject(new RemoteWorldError('disconnected', 'Connection closed before subscribe could be sent'));
      }
    });
  }

  private closeSubscription(id: string): void {
    const state = this.subscriptions.get(id);
    if (!state || state.closed) return;
    state.closed = true;
    this.subscriptions.delete(id);
    if (this.connectedFlag) this.sendRaw({ type: 'unsubscribe', id });
  }

  private handleEventBatch(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string' || !Array.isArray(message.events)) return;
    const state = this.subscriptions.get(message.id);
    if (!state || state.closed) return;
    const rawEvents = message.events;
    const nextCursor = typeof message.nextCursor === 'number' && Number.isInteger(message.nextCursor) && message.nextCursor >= 0
      ? message.nextCursor
      : null;
    state.chain = state.chain
      .then(async () => {
        if (state.closed) return;
        for (const raw of rawEvents) {
          const event = decodeEvent(raw);
          if (!event) continue;
          try {
            await state.onEvent(event);
          } catch {
            // Listener failures do not stall the subscription; delivery is at-least-once.
          }
          if (state.closed) return;
        }
        if (nextCursor === null || state.closed) return;
        state.lastAckedCursor = state.lastAckedCursor === undefined ? nextCursor : Math.max(state.lastAckedCursor, nextCursor);
        this.sendRaw({ type: 'ack', id: state.id, cursor: state.lastAckedCursor });
      })
      .catch(() => { /* keep the chain usable */ });
  }
}
