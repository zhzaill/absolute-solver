/**
 * Remote World gateway (Cortico API 6).
 *
 * External apps/devices connect over WebSocket, authenticate with a clientId +
 * token from `worlds.remote.clients`, register tools in `hello`, push events
 * through `host.pushEvent`, and subscribe to `host.store` ranges.
 *
 * Tool calls are owned by the gateway (`tool_call` frames with ids) so they
 * survive a client reconnect: pending calls are re-sent after the next welcome
 * with the same id and only fail on timeout, explicit failure, or gateway stop.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { LABEL, ID, resolveConfig } from './config.js';
import {
  HELLO_TIMEOUT_MS,
  MAX_ARGS_BYTES,
  MAX_ID_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_SUBSCRIPTIONS,
  POLL_BATCH_LIMIT,
  PROTOCOL_VERSION,
  TOOL_NAME_RE,
  errorMessage,
  isPlainObject,
  matchesFilter,
  serializeStoredEvent,
  validateFilter,
  validateHelloTools,
  validateIdempotencyKey,
  validateRemoteEvent,
  validateToolResult,
} from './protocol.js';

const WS_OPEN = 1;
const NOOP_LOG = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
/** Bounded in-memory audit trail size. */
export const MAX_AUDIT_ENTRIES = 200;
const MAX_CALLS = 48;
/** Bounded per-client push_event idempotency cache size. */
export const MAX_PUSH_IDEMPOTENCY_ENTRIES = 256;
const HEARTBEAT_CLOSE_CODE = 4009;

function cloneAuditEntry(entry) {
  const copy = { ...entry };
  if (Array.isArray(entry.tools)) copy.tools = [...entry.tools];
  if (Array.isArray(entry.clients)) {
    copy.clients = entry.clients.map((client) => ({
      ...client,
      scopes: [...client.scopes],
      tools: [...client.tools],
    }));
  }
  return copy;
}

function sendJson(socket, message) {
  if (!socket || socket.readyState !== WS_OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function tokenDigest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

/** Length-independent comparison so token checks do not leak token length. */
function tokensEqual(expected, actual) {
  return timingSafeEqual(tokenDigest(expected), tokenDigest(actual));
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => {
    let done = false;
    let timer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      // Peers that never replied to close are terminated so stop() cannot hang.
      for (const socket of server.clients || []) {
        try { socket.terminate?.(); } catch { /* peer already closed */ }
      }
      finish();
    }, 1500);
    timer.unref?.();
    try { server.close(finish); } catch { finish(); }
  });
}

function formatHostForUrl(bind) {
  if (bind === '0.0.0.0' || bind === '::' || bind === '') return '127.0.0.1';
  return bind.includes(':') ? `[${bind}]` : bind;
}

export class RemoteWorld {
  id = ID;
  label = LABEL;
  // Catalog reads must not evict recent calls from the operator view.
  #calls = [];

  constructor(ctx = {}) {
    this.ctx = ctx && typeof ctx === 'object' ? ctx : {};
    this.config = resolveConfig(this.ctx.cfg);
    this.host = null;
    this.server = null;
    this.serverPort = null;
    this.lastError = null;
    /** clientId -> currently authenticated connection record */
    this.records = new Map();
    /** socket -> transport-level connection state (handshake, record, push chain) */
    this.conns = new Map();
    /** clientId -> Map(callId -> pending tool call); survives reconnect */
    this.pendingByClient = new Map();
    this.callSeq = 0;
    this.pingSeq = 0;
    /** Bounded in-memory audit ring (oldest first). */
    this.audit = [];
    /** clientId -> Map(idempotencyKey -> { cursor }); survives reconnect, in-memory only. */
    this.pushIdempotencyByClient = new Map();
  }

  /** Actual bound port (useful when configured with port 0). Null before start/after stop. */
  get port() {
    return this.serverPort;
  }

  /** WebSocket URL for the bound port, or null when not started. */
  get url() {
    if (this.serverPort === null || this.serverPort === undefined) return null;
    return `ws://${formatHostForUrl(this.config.bind)}:${this.serverPort}`;
  }

  get log() {
    return this.host?.log || NOOP_LOG;
  }

  // ── Cortico World contract ─────────────────────────────────────────

  envPromptVars() {
    const connected = [...this.records.values()].filter((record) => record.socket?.readyState === WS_OPEN);
    const tools = this.snapshotCatalog().tools;
    return {
      'remote.status': this.serverPort !== null
        ? `listening on ${this.url}`
        : this.lastError || 'not started',
      'remote.clients': connected.length
        ? connected.map((record) => `${record.clientId} (${[...record.scopes].join(', ') || 'no scopes'})`).join(', ')
        : 'no remote clients connected',
      'remote.tools': tools.length
        ? `${tools.length} remote tool(s): ${tools.map((tool) => tool.name).join(', ')}`
        : 'no remote tools exposed',
    };
  }

  /**
   * Build the current dynamic catalog without recording an audit entry.
   * Clients entry `tools` lists the raw tool names the client contributes
   * (empty when the client lacks the `tools` scope).
   */
  snapshotCatalog() {
    const tools = [];
    const toolNames = [];
    const clients = [];
    const prefix = this.config.toolPrefix;
    for (const record of this.records.values()) {
      if (record.socket?.readyState !== WS_OPEN) continue;
      const clientTools = [];
      if (record.scopes.has('tools')) {
        const clientId = record.clientId;
        for (const tool of record.tools.values()) {
          const toolName = tool.name;
          const fullName = `${prefix}${clientId}_${toolName}`;
          toolNames.push(fullName);
          clientTools.push(toolName);
          tools.push({
            name: fullName,
            tags: ['act'],
            description: tool.description,
            parameters: tool.parameters,
            handler: async (args = {}, ctx = {}) => this.callRemoteTool(clientId, toolName, args, ctx),
          });
        }
      }
      clients.push({ clientId: record.clientId, scopes: [...record.scopes], tools: clientTools });
    }
    return { tools, toolNames, clients };
  }

  /**
   * First-class Cortico tools for every tool registered by a currently
   * connected client granted the `tools` scope. Names are
   * `${toolPrefix}${clientId}_${toolName}`. Every call records a `catalog`
   * audit snapshot (bounded ring).
   */
  tools() {
    const snapshot = this.snapshotCatalog();
    this.recordAudit({
      at: new Date().toISOString(),
      kind: 'catalog',
      tools: snapshot.toolNames,
      clients: snapshot.clients,
    });
    return snapshot.tools;
  }

  // ── Audit trail ───────────────────────────────────────────────────

  recordAudit(entry) {
    this.audit.push(entry);
    while (this.audit.length > MAX_AUDIT_ENTRIES) this.audit.shift();
  }

  recordDenied(clientId, action, requiredScope) {
    this.recordAudit({
      at: new Date().toISOString(),
      kind: 'denied',
      clientId,
      action,
      requiredScope,
    });
    this.log.debug?.(`${LABEL} scope denied`, { clientId, action, requiredScope });
  }

  /** Shallow copy of the bounded audit ring (oldest first). */
  auditLog() {
    return this.audit.map(cloneAuditEntry);
  }

  #beginCall(clientId, tool, hostCallId) {
    // Only identifiers. Never retain ctx, args, result/error or blobs here.
    const id = value => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value)
      && !this.config.clients.some(client => client.token === value) ? value : null;
    const call = {
      kind: 'call', at: new Date().toISOString(), clientId: id(clientId), tool: id(tool),
      hostCallId: id(hostCallId), wireId: null, sends: 0, status: 'pending', endedAt: null, lateAt: null,
    };
    this.#calls.unshift(call);
    if (this.#calls.length > MAX_CALLS) this.#calls.pop();
    this.recordAudit(call);
    return call;
  }

  webUi(language = 'zh') {
    const isEn = String(language).startsWith('en');
    const connected = [...this.records.values()].filter((record) => record.socket?.readyState === WS_OPEN);
    const toolCount = this.snapshotCatalog().tools.length;
    const running = this.server !== null && this.serverPort !== null;
    const lastAudit = this.audit.length ? this.audit[this.audit.length - 1] : null;
    return {
      label: LABEL,
      panels: [{ id: 'calls', title: isEn ? 'Tool calls' : '调用记录', getMethods: ['snapshot'] }],
      invoke: async (panel, method) => {
        if (panel !== 'calls' || method !== 'snapshot') throw new Error('Unknown Remote World panel method');
        return { version: 1, calls: this.#calls.map(call => ({ ...call })) };
      },
      lamps: [
        {
          label: isEn ? 'Server' : '服务端',
          state: running ? 'online' : this.lastError ? 'error' : 'offline',
          hint: this.lastError || (running ? this.url : 'not started'),
        },
        {
          label: isEn ? 'Clients' : '客户端',
          state: connected.length > 0 ? 'online' : 'offline',
          hint: `${connected.length}/${this.config.clients.length}`,
        },
        {
          label: isEn ? 'Tools' : '工具',
          state: toolCount > 0 ? 'online' : 'offline',
          hint: String(toolCount),
        },
      ],
      badges: [
        { label: isEn ? 'Port' : '端口', value: this.serverPort ?? this.config.port, tone: running ? 'on' : 'off' },
        { label: isEn ? 'Clients' : '客户端', value: `${connected.length}/${this.config.clients.length}`, tone: connected.length > 0 ? 'on' : 'off' },
        { label: isEn ? 'Tools' : '工具', value: toolCount, tone: toolCount > 0 ? 'on' : 'off' },
        {
          label: isEn ? 'Audit' : '审计',
          value: lastAudit ? `${lastAudit.kind} ${lastAudit.at}` : 'none',
          tone: lastAudit ? 'on' : 'off',
        },
      ],
    };
  }

  async start(host = {}) {
    if (this.server) throw new Error(`${LABEL} is already running`);
    this.config = resolveConfig(this.ctx.cfg);
    this.host = host && typeof host === 'object' ? host : {};
    this.lastError = null;
    const { bind, port } = this.config;
    const server = new WebSocketServer({
      host: bind,
      port,
      maxPayload: MAX_PAYLOAD_BYTES,
      clientTracking: true,
    });
    this.server = server;
    server.on('connection', (socket) => { this.onConnection(socket); });
    server.on('error', (error) => {
      this.lastError = errorMessage(error);
      this.log.warn?.(`${LABEL} server error`, { error: this.lastError });
    });
    try {
      await new Promise((resolve, reject) => {
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        server.once('listening', onListening);
        server.once('error', onError);
      });
    } catch (error) {
      this.lastError = errorMessage(error);
      await this.stop();
      throw error;
    }
    const address = typeof server.address === 'function' ? server.address() : null;
    this.serverPort = address && typeof address === 'object' ? address.port : port;
    this.log.info?.(`${LABEL} gateway listening`, {
      bind,
      port: this.serverPort,
      clients: this.config.clients.length,
    });
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.serverPort = null;

    // Every pending tool call must settle as a failed receipt; no caller should hang on stop().
    for (const [clientId, pendingMap] of this.pendingByClient) {
      const socket = this.records.get(clientId)?.socket;
      for (const entry of pendingMap.values()) {
        sendJson(socket, { type: 'tool_cancel', id: entry.id, reason: 'shutdown' });
        entry.resolve({
          text: `Remote World gateway stopped before client "${clientId}" answered tool "${entry.tool}".`,
          failed: true,
        }, 'shutdown');
      }
    }
    this.pendingByClient.clear();
    this.pushIdempotencyByClient.clear();

    for (const conn of this.conns.values()) {
      if (conn.handshakeTimer) {
        clearTimeout(conn.handshakeTimer);
        conn.handshakeTimer = null;
      }
      this.clearHeartbeat(conn);
      if (conn.record) this.clearSubscriptions(conn.record);
    }

    if (server) {
      for (const socket of server.clients || []) {
        try { socket.close(1001, 'gateway_stopped'); } catch { /* already closed */ }
      }
      await closeServer(server);
    }
    this.records.clear();
    this.conns.clear();
    this.host = null;
  }

  // ── Connection lifecycle ───────────────────────────────────────────

  onConnection(socket) {
    const conn = { socket, clientId: null, record: null, handshakeTimer: null, pushChain: null, heartbeat: null };
    this.conns.set(socket, conn);
    conn.handshakeTimer = setTimeout(() => {
      conn.handshakeTimer = null;
      if (conn.clientId || socket.readyState !== WS_OPEN) return;
      sendJson(socket, {
        type: 'error',
        code: 'handshake_timeout',
        message: `No hello received within ${HELLO_TIMEOUT_MS} ms`,
      });
      try { socket.close(4008, 'handshake_timeout'); } catch { /* already closed */ }
    }, HELLO_TIMEOUT_MS);
    conn.handshakeTimer.unref?.();
    socket.on('message', (data, isBinary) => { this.onSocketMessage(conn, data, isBinary); });
    socket.on('close', () => { this.onSocketClose(conn); });
    socket.on('error', (error) => {
      this.log.debug?.(`${LABEL} client socket error`, { error: errorMessage(error) });
    });
  }

  onSocketClose(conn) {
    if (conn.handshakeTimer) {
      clearTimeout(conn.handshakeTimer);
      conn.handshakeTimer = null;
    }
    this.clearHeartbeat(conn);
    this.conns.delete(conn.socket);
    const record = conn.record;
    // A replaced connection must not tear down the record that replaced it.
    if (record && conn.clientId && this.records.get(conn.clientId) === record) {
      record.socket = null;
      this.clearSubscriptions(record);
      this.records.delete(conn.clientId);
      this.log.debug?.(`${LABEL} client disconnected`, { clientId: conn.clientId });
    }
  }

  sendError(socket, code, message, id) {
    sendJson(socket, {
      type: 'error',
      ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
      code,
      message,
    });
  }

  // ── Message dispatch ───────────────────────────────────────────────

  onSocketMessage(conn, data, isBinary) {
    if (isBinary) {
      this.sendError(conn.socket, 'bad_message', 'Binary frames are not supported');
      return;
    }
    let text;
    try {
      text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    } catch {
      text = '';
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.sendError(conn.socket, 'bad_message', 'Message is not valid JSON');
      return;
    }
    if (!isPlainObject(message) || typeof message.type !== 'string') {
      this.sendError(conn.socket, 'bad_message', 'Message must be a JSON object with a string type');
      return;
    }

    const respond = (result) => {
      if (!result || result.ok !== false) return;
      const id = typeof message.id === 'string' ? message.id : undefined;
      this.sendError(conn.socket, result.code || 'bad_message', result.message || 'Malformed message', id);
      if (result.close) {
        try { conn.socket.close(result.closeCode || 4000, result.code || 'bad_message'); } catch { /* already closed */ }
      }
    };

    try {
      if (!conn.clientId) {
        if (message.type !== 'hello') {
          this.sendError(conn.socket, 'bad_message', 'Expected hello before other messages');
          return;
        }
        respond(this.handleHello(conn, message));
        return;
      }
      const record = conn.record;
      // Ignore frames from a connection that has already been replaced.
      if (!record || this.records.get(conn.clientId) !== record) return;

      switch (message.type) {
        case 'hello':
          this.sendError(conn.socket, 'bad_message', 'Already authenticated');
          return;
        case 'tool_result':
          respond(this.handleToolResult(conn, message));
          return;
        case 'push_event':
          this.queuePushEvent(conn, message);
          return;
        case 'subscribe':
          respond(this.handleSubscribe(conn, message));
          return;
        case 'unsubscribe':
          respond(this.handleUnsubscribe(conn, message));
          return;
        case 'ack':
          respond(this.handleClientAck(conn, message));
          return;
        case 'pong':
          this.handlePong(conn, message);
          return;
        default:
          this.sendError(conn.socket, 'bad_message', `Unknown message type: ${message.type}`);
      }
    } catch (error) {
      this.log.warn?.(`${LABEL} message handling failed`, { type: message.type, error: errorMessage(error) });
      this.sendError(conn.socket, 'bad_message', 'Malformed message');
    }
  }

  // ── hello ──────────────────────────────────────────────────────────

  handleHello(conn, msg) {
    const fail = (code, message, closeCode = 4000) => ({ ok: false, code, message, close: true, closeCode });
    if (msg.protocol !== PROTOCOL_VERSION) {
      return fail('unsupported_protocol', `Unsupported protocol version: ${String(msg.protocol)}`, 4002);
    }
    const clientId = msg.clientId;
    if (typeof clientId !== 'string' || clientId.length > 64 || !TOOL_NAME_RE.test(clientId)) {
      return fail('bad_message', 'hello.clientId must match ^[a-zA-Z0-9_]+$ and be at most 64 characters');
    }
    if (typeof msg.token !== 'string' || msg.token.length === 0 || msg.token.length > 512) {
      return fail('unauthorized', 'Unknown clientId or invalid token', 4003);
    }
    const configured = this.config.clients.find((client) => client.clientId === clientId);
    if (!configured || !tokensEqual(configured.token, msg.token)) {
      return fail('unauthorized', 'Unknown clientId or invalid token', 4003);
    }
    if (msg.label !== undefined && (typeof msg.label !== 'string' || msg.label.length > MAX_LABEL_LENGTH)) {
      return fail('bad_message', `hello.label must be a string of at most ${MAX_LABEL_LENGTH} characters`);
    }
    const parsedTools = validateHelloTools(msg.tools);
    if (!parsedTools.ok) return fail(parsedTools.code, parsedTools.message);

    const scopes = new Set(configured.scopes);
    // Tools are only exposed with the `tools` scope; otherwise the declaration is ignored.
    const tools = new Map();
    if (scopes.has('tools')) {
      for (const tool of parsedTools.tools) tools.set(tool.name, tool);
    } else if (parsedTools.tools.length > 0) {
      this.recordDenied(clientId, 'hello.tools', 'tools');
    }

    if (conn.handshakeTimer) {
      clearTimeout(conn.handshakeTimer);
      conn.handshakeTimer = null;
    }

    const previous = this.records.get(clientId);
    if (previous) {
      this.clearSubscriptions(previous);
      if (previous.socket && previous.socket !== conn.socket) {
        const previousConn = this.conns.get(previous.socket);
        if (previousConn) this.clearHeartbeat(previousConn);
        try { previous.socket.close(4001, 'replaced'); } catch { /* already closed */ }
      }
    }

    const record = {
      clientId,
      scopes,
      tools,
      socket: conn.socket,
      label: typeof msg.label === 'string' ? msg.label : '',
      subscriptions: new Map(),
    };
    conn.clientId = clientId;
    conn.record = record;
    this.records.set(clientId, record);

    sendJson(conn.socket, {
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      clientId,
      scopes: [...scopes],
      actualPort: this.serverPort,
    });
    this.startHeartbeat(conn);
    this.log.info?.(`${LABEL} client connected`, {
      clientId,
      scopes: [...scopes],
      tools: tools.size,
      replaced: Boolean(previous),
    });

    // Re-send every still-pending tool call with the same id so the client can
    // reconcile without re-executing side effects.
    const pending = this.pendingByClient.get(clientId);
    if (pending) {
      for (const entry of pending.values()) entry.send(conn.socket);
    }
    return null;
  }

  // ── Heartbeat ─────────────────────────────────────────────────────

  /**
   * After authentication, send `ping { id }` every `heartbeatMs`. If the
   * previous ping was not answered with `pong { id }` before the next tick,
   * close the socket with 4009 `heartbeat_timeout` (normal close cleanup;
   * pending tool calls stay for reconnect). `heartbeatMs: 0` disables pings.
   */
  startHeartbeat(conn) {
    const interval = this.config.heartbeatMs;
    this.clearHeartbeat(conn);
    if (!interval) return;
    const heartbeat = { timer: null, pendingId: null };
    conn.heartbeat = heartbeat;
    heartbeat.timer = setInterval(() => {
      if (conn.heartbeat !== heartbeat) return;
      const socket = conn.socket;
      if (socket.readyState !== WS_OPEN || this.records.get(conn.clientId)?.socket !== socket) {
        this.clearHeartbeat(conn);
        return;
      }
      if (heartbeat.pendingId !== null) {
        this.clearHeartbeat(conn);
        this.log.debug?.(`${LABEL} heartbeat timeout`, { clientId: conn.clientId });
        try { socket.close(HEARTBEAT_CLOSE_CODE, 'heartbeat_timeout'); } catch { /* already closed */ }
        return;
      }
      const id = `ping-${++this.pingSeq}`;
      heartbeat.pendingId = id;
      sendJson(socket, { type: 'ping', id });
    }, interval);
    heartbeat.timer.unref?.();
  }

  clearHeartbeat(conn) {
    const heartbeat = conn?.heartbeat;
    if (!heartbeat) return;
    conn.heartbeat = null;
    if (heartbeat.timer) {
      clearInterval(heartbeat.timer);
      heartbeat.timer = null;
    }
  }

  handlePong(conn, msg) {
    const heartbeat = conn.heartbeat;
    if (!heartbeat) return null;
    if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > MAX_ID_LENGTH) return null;
    // Unknown ping ids and malformed pongs are ignored without error.
    if (heartbeat.pendingId !== null && msg.id === heartbeat.pendingId) heartbeat.pendingId = null;
    return null;
  }

  // ── Tool calls ─────────────────────────────────────────────────────

  async callRemoteTool(clientId, toolName, args, ctx = {}) {
    const call = this.#beginCall(clientId, toolName, ctx?.callId);
    const finish = (status, outcome) => {
      call.status = status;
      call.endedAt = new Date().toISOString();
      return outcome;
    };
    const reject = (status, text) => finish(status, { text, failed: true });
    const record = this.records.get(clientId);
    if (!record || record.socket?.readyState !== WS_OPEN) {
      return reject('offline', `Remote World client "${clientId}" is offline; tool "${toolName}" was not called.`);
    }
    const safeArgs = isPlainObject(args) ? args : {};
    let serializedArgs;
    try {
      serializedArgs = JSON.stringify(safeArgs);
    } catch {
      return reject('invalid_args', `Remote tool "${toolName}" arguments are not JSON-serializable.`);
    }
    if (typeof serializedArgs !== 'string' || Buffer.byteLength(serializedArgs, 'utf8') > MAX_ARGS_BYTES) {
      return reject('invalid_args', `Remote tool "${toolName}" arguments exceed ${MAX_ARGS_BYTES} bytes or are not JSON-serializable.`);
    }

    const signal = ctx && typeof ctx === 'object' ? ctx.signal : undefined;
    if (signal?.aborted) {
      return reject('cancelled', `Remote tool "${toolName}" on client "${clientId}" was cancelled before it started (aborted).`);
    }

    let pendingMap = this.pendingByClient.get(clientId);
    if (!pendingMap) {
      pendingMap = new Map();
      this.pendingByClient.set(clientId, pendingMap);
    }
    const id = `call-${++this.callSeq}-${randomUUID().slice(0, 8)}`;
    call.wireId = id;
    const deadlineMs = Date.now() + this.config.callTimeoutMs;

    return await new Promise((resolve) => {
      let entry;
      let cleanupAbort = null;
      let settled = false;
      const settle = (outcome, status) => {
        if (settled) return;
        settled = true;
        if (entry?.timer) clearTimeout(entry.timer);
        if (cleanupAbort) {
          try { cleanupAbort(); } catch { /* ignore */ }
          cleanupAbort = null;
        }
        resolve(finish(status, outcome));
      };
      const removePending = () => {
        const current = this.pendingByClient.get(clientId);
        if (!current || current.get(id) !== entry) return false;
        current.delete(id);
        if (current.size === 0) this.pendingByClient.delete(clientId);
        return true;
      };
      const sendCancel = (reason) => {
        const socket = this.records.get(clientId)?.socket;
        sendJson(socket, { type: 'tool_cancel', id, reason });
      };

      entry = {
        id,
        clientId,
        tool: toolName,
        timer: null,
        resolve: settle,
        send(socket) {
          if (sendJson(socket, { type: 'tool_call', id, tool: toolName, args: safeArgs, deadlineMs })) call.sends++;
        },
      };
      entry.timer = setTimeout(() => {
        if (!removePending()) return;
        sendCancel('timeout');
        settle({
          text: `Remote tool "${toolName}" on client "${clientId}" timed out after ${this.config.callTimeoutMs} ms and was cancelled.`,
          failed: true,
        }, 'timeout');
      }, this.config.callTimeoutMs);
      entry.timer.unref?.();

      pendingMap.set(id, entry);
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          if (!removePending()) return;
          sendCancel('aborted');
          settle({
            text: `Remote tool "${toolName}" on client "${clientId}" was cancelled (aborted).`,
            failed: true,
          }, 'cancelled');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => { signal.removeEventListener('abort', onAbort); };
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      // If send fails because the socket just dropped, the pending entry stays
      // alive and is re-sent after the client reconnects (or fails on timeout).
      entry.send(record.socket);
    });
  }

  handleToolResult(conn, msg) {
    const parsed = validateToolResult(msg);
    if (!parsed.ok) return { ok: false, code: 'bad_message', message: parsed.error };
    const { id, succeeded, text, error, blobs } = parsed.result;
    const pendingMap = this.pendingByClient.get(conn.clientId);
    const entry = pendingMap?.get(id);
    if (!entry) {
      // A valid, same-client late reply is evidence, not a new terminal outcome.
      const call = this.#calls.find(c => c.wireId === id && c.clientId === conn.clientId);
      if (call && !call.lateAt && ['timeout', 'cancelled', 'shutdown'].includes(call.status)) {
        call.lateAt = new Date().toISOString();
      }
      return null;
    }
    pendingMap.delete(id);
    if (pendingMap.size === 0) this.pendingByClient.delete(conn.clientId);
    if (succeeded) entry.resolve({ text, ...(blobs?.length ? { blobs } : {}) }, 'succeeded');
    else entry.resolve({ text: error, failed: true }, 'failed');
    return null;
  }

  // ── push_event ─────────────────────────────────────────────────────

  queuePushEvent(conn, msg) {
    if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > MAX_ID_LENGTH) {
      this.sendError(conn.socket, 'bad_message', `push_event.id must be a non-empty string of at most ${MAX_ID_LENGTH} characters`, typeof msg.id === 'string' ? msg.id : undefined);
      return;
    }
    // Serialize per connection so cursor assignment follows the client's send order.
    const previous = conn.pushChain || Promise.resolve();
    conn.pushChain = previous
      .then(() => this.handlePushEvent(conn, msg))
      .catch((error) => {
        this.log.warn?.(`${LABEL} push_event failed`, { error: errorMessage(error) });
        sendJson(conn.socket, { type: 'ack', id: msg.id, ok: false, code: 'failed', error: errorMessage(error) });
      });
  }

  async handlePushEvent(conn, msg) {
    const record = conn.record;
    if (!record || this.records.get(conn.clientId) !== record) return;
    const ackError = (code, error) => sendJson(conn.socket, { type: 'ack', id: msg.id, ok: false, code, error });
    if (!record.scopes.has('event.push')) {
      this.recordDenied(conn.clientId, 'push_event', 'event.push');
      ackError('forbidden', 'Client is not granted scope event.push');
      return;
    }
    const keyCheck = validateIdempotencyKey(msg.idempotencyKey);
    if (!keyCheck.ok) {
      ackError('bad_message', keyCheck.error);
      return;
    }
    const validated = validateRemoteEvent(msg.event, this.config.eventPrefix);
    if (!validated.ok) {
      ackError('bad_message', validated.error);
      return;
    }
    const idempotencyKey = keyCheck.key;
    if (idempotencyKey !== undefined) {
      const cached = this.pushIdempotencyByClient.get(conn.clientId)?.get(idempotencyKey);
      if (cached) {
        // Duplicate key: same cached cursor, host not called again.
        sendJson(conn.socket, { type: 'ack', id: msg.id, ok: true, cursor: cached.cursor });
        return;
      }
    }
    if (!this.host || typeof this.host.pushEvent !== 'function') {
      ackError('unavailable', 'Cortico host does not expose pushEvent');
      return;
    }
    try {
      const event = validated.event;
      // origin and delivery trigger are left to the host defaults:
      // origin defaults to external and trigger to the host's external-event default.
      const envelope = await this.host.pushEvent({
        type: event.type,
        ts: new Date().toISOString(),
        source: this.id,
        text: event.text,
        ...(event.meta !== undefined ? { meta: event.meta } : {}),
        ...(event.tags !== undefined ? { tags: event.tags } : {}),
        ...(event.blobs !== undefined ? { blobs: event.blobs } : {}),
      });
      if (idempotencyKey !== undefined) {
        let cache = this.pushIdempotencyByClient.get(conn.clientId);
        if (!cache) {
          cache = new Map();
          this.pushIdempotencyByClient.set(conn.clientId, cache);
        }
        cache.set(idempotencyKey, { cursor: envelope?.cursor });
        while (cache.size > MAX_PUSH_IDEMPOTENCY_ENTRIES) {
          const oldest = cache.keys().next().value;
          cache.delete(oldest);
        }
      }
      sendJson(conn.socket, { type: 'ack', id: msg.id, ok: true, cursor: envelope?.cursor });
    } catch (error) {
      ackError('failed', errorMessage(error));
    }
  }

  // ── subscribe / polling ────────────────────────────────────────────

  handleSubscribe(conn, msg) {
    const record = conn.record;
    if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > MAX_ID_LENGTH) {
      return { ok: false, code: 'bad_message', message: `subscribe.id must be a non-empty string of at most ${MAX_ID_LENGTH} characters` };
    }
    const ackError = (code, error) => {
      sendJson(conn.socket, { type: 'ack', id: msg.id, ok: false, code, error });
      return null;
    };
    if (!record.scopes.has('event.read')) {
      this.recordDenied(conn.clientId, 'subscribe', 'event.read');
      return ackError('forbidden', 'Client is not granted scope event.read');
    }

    let cursor;
    if (msg.cursor !== undefined) {
      if (!Number.isInteger(msg.cursor) || msg.cursor < 0) return ackError('bad_message', 'subscribe.cursor must be a non-negative integer');
      cursor = msg.cursor;
    }
    const parsedFilter = validateFilter(msg.filter);
    if (!parsedFilter.ok) return ackError('bad_message', parsedFilter.error);

    // Re-subscribing with an existing id replaces the previous subscription.
    const existing = record.subscriptions.get(msg.id);
    if (existing) {
      this.stopSubscription(existing);
      record.subscriptions.delete(msg.id);
    }
    if (record.subscriptions.size >= MAX_SUBSCRIPTIONS) {
      return ackError('bad_message', `At most ${MAX_SUBSCRIPTIONS} subscriptions per connection`);
    }
    const store = this.host?.store;
    if (!store || typeof store.latestCursor !== 'function' || typeof store.range !== 'function') {
      return ackError('unavailable', 'Cortico host does not expose an event store');
    }
    let scanCursor;
    if (cursor !== undefined) {
      scanCursor = cursor;
    } else {
      try {
        scanCursor = store.latestCursor();
      } catch (error) {
        return ackError('unavailable', errorMessage(error));
      }
    }
    if (!Number.isInteger(scanCursor) || scanCursor < 0) return ackError('unavailable', 'Event store returned an invalid cursor');

    const sub = {
      id: msg.id,
      filter: parsedFilter.filter,
      scanCursor,
      lastAck: null,
      timer: null,
      closed: false,
    };
    record.subscriptions.set(sub.id, sub);
    // Additive grant ack: lets an SDK resolve subscribe() after scope/validation checks.
    sendJson(conn.socket, { type: 'ack', id: msg.id, ok: true });
    this.pollSubscription(record, sub);
    sub.timer = setInterval(() => { this.pollSubscription(record, sub); }, this.config.subscribePollMs);
    sub.timer.unref?.();
    return null;
  }

  pollSubscription(record, sub) {
    if (sub.closed) return;
    if (this.records.get(record.clientId) !== record) {
      this.stopSubscription(sub);
      return;
    }
    const socket = record.socket;
    if (!socket || socket.readyState !== WS_OPEN) return;
    const store = this.host?.store;
    if (!store) return;
    let latest;
    try {
      latest = store.latestCursor();
    } catch (error) {
      this.stopSubscription(sub);
      this.sendError(socket, 'store_error', errorMessage(error), sub.id);
      return;
    }
    if (!Number.isInteger(latest) || latest <= sub.scanCursor) return;

    // EventStore.range is inclusive on both ends and, with a limit, keeps the
    // newest entries; bound the window explicitly so no early cursor is skipped.
    const windowEnd = Math.min(latest, sub.scanCursor + POLL_BATCH_LIMIT);
    let events;
    try {
      events = store.range({ fromCursor: sub.scanCursor + 1, toCursor: windowEnd, limit: POLL_BATCH_LIMIT });
    } catch (error) {
      this.stopSubscription(sub);
      this.sendError(socket, 'store_error', errorMessage(error), sub.id);
      return;
    }
    if (!Array.isArray(events)) events = [];
    const inWindow = events.filter((event) => (
      event && Number.isInteger(event.cursor) && event.cursor > sub.scanCursor && event.cursor <= windowEnd
    ));
    // Advance the scan position through filtered-out events too, so they are
    // never re-scanned; nextCursor on the wire stays at the last sent event.
    sub.scanCursor = inWindow.length ? inWindow[inWindow.length - 1].cursor : windowEnd;
    const matched = [];
    for (const event of inWindow) {
      if (!matchesFilter(sub.filter, event)) continue;
      const serialized = serializeStoredEvent(event);
      if (serialized) matched.push(serialized);
    }
    if (matched.length === 0) return;
    const nextCursor = matched[matched.length - 1].cursor;
    sendJson(socket, { type: 'event_batch', id: sub.id, events: matched, nextCursor });
  }

  handleUnsubscribe(conn, msg) {
    if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > MAX_ID_LENGTH) {
      return { ok: false, code: 'bad_message', message: `unsubscribe.id must be a non-empty string of at most ${MAX_ID_LENGTH} characters` };
    }
    const record = conn.record;
    const sub = record.subscriptions.get(msg.id);
    if (sub) {
      this.stopSubscription(sub);
      record.subscriptions.delete(msg.id);
    }
    sendJson(conn.socket, { type: 'ack', id: msg.id, ok: true });
    return null;
  }

  handleClientAck(conn, msg) {
    if (typeof msg.id !== 'string' || msg.id.length === 0 || msg.id.length > MAX_ID_LENGTH) {
      return { ok: false, code: 'bad_message', message: `ack.id must be a non-empty string of at most ${MAX_ID_LENGTH} characters` };
    }
    if (!Number.isInteger(msg.cursor) || msg.cursor < 0) {
      return { ok: false, code: 'bad_message', message: 'ack.cursor must be a non-negative integer' };
    }
    const sub = conn.record.subscriptions.get(msg.id);
    if (sub && (sub.lastAck === null || msg.cursor > sub.lastAck)) {
      sub.lastAck = msg.cursor;
      this.log.debug?.(`${LABEL} subscription ack`, { clientId: conn.clientId, id: sub.id, cursor: sub.lastAck });
    }
    return null;
  }

  stopSubscription(sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    if (sub.timer) {
      clearInterval(sub.timer);
      sub.timer = null;
    }
  }

  clearSubscriptions(record) {
    if (!record || !record.subscriptions) return;
    for (const sub of record.subscriptions.values()) this.stopSubscription(sub);
    record.subscriptions.clear();
  }
}
