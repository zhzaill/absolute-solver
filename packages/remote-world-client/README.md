# remote-world-client

Zero-dependency TypeScript SDK for the Cortico **Remote World** gateway protocol v0 (see [`../cortico-world-remote`](../cortico-world-remote/README.md)). It uses the global `WebSocket` (Node.js ≥ 22; browsers/Edge runtimes with a global `WebSocket` also work), sends JSON text frames, and compiles to ESM with type declarations.

The build compiles `src/` to `dist/` with `tsc` (build output is git-ignored). Build and test from the monorepo root:

```powershell
npm run build:remote-client
node --test packages/remote-world-client/test/*.test.mjs
```

## Quick start

```ts
import { RemoteWorldClient, RemoteWorldError } from 'remote-world-client';

const client = new RemoteWorldClient({
  url: 'ws://127.0.0.1:17901',
  clientId: 'alpha',
  token: 'replace-me',
  label: 'My app',
  reconnectBaseMs: 250,
  reconnectMaxMs: 5000,
  connectTimeoutMs: 10_000,
});

// Tools must be registered before connect().
client.tool(
  'add',
  'Add two numbers',
  { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  async (args, ctx) => {
    // ctx = { callId, deadlineMs? }
    return String(Number(args.a) + Number(args.b));
  },
);

await client.connect(); // resolves after `welcome`, rejects on `error`/timeout

const { cursor } = await client.pushEvent({ type: 'remote.ping', text: 'hello', meta: { at: Date.now() } });

const subscription = await client.subscribe({ cursor: 0 }, (event) => {
  console.log(event.cursor, event.type, event.source, event.text);
});
// ... later
subscription.close();
await client.close();
```

## API

### `new RemoteWorldClient(options)`

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `url` | `string` | — | Gateway WebSocket URL |
| `clientId` | `string` | — | Must match `^[a-zA-Z0-9_]+$` (≤ 64 chars) |
| `token` | `string` | — | Shared token; never logged |
| `label` | `string` | — | Optional label sent in `hello` |
| `reconnect` | `boolean` | `true` | Auto-reconnect after an unexpected close |
| `reconnectBaseMs` | `number` | `250` | First reconnect delay; doubles per failed attempt |
| `reconnectMaxMs` | `number` | `5000` | Backoff cap |
| `connectTimeoutMs` | `number` | `10_000` | Handshake + request timeout |

Read-only state: `connected`, `scopes` (granted scopes from the last `welcome`), `negotiatedProtocol`, `reconnectAttempts`, `lastError`.

### `client.tool(name, description, parameters, handler): this`

Registers a tool advertised in `hello`. Name must match `^[a-zA-Z0-9_]+$` (≤ 64 chars; same rule as the gateway), parameters must be a JSON Schema object, duplicates are rejected. Must be called before `connect()`.

The handler receives `(args, ctx)` with `ctx = { callId, deadlineMs? }` and may be sync or async:

- returning a `string` sends it as `text`;
- returning `{ text, blobs? }` keeps `text` (and preserve `blobs` on the cached local result; protocol v0 frames and the gateway currently forward `text` only);
- throwing/rejecting sends `{ ok:false, error: message }`;
- any other return value sends a clear `{ ok:false, error }` failure.

### `connect(): Promise<void>`

Opens the WebSocket, sends `hello` (with every registered tool), and resolves when `welcome` arrives. Rejects with `RemoteWorldError` on `error` frames (e.g. `unauthorized`, `unsupported_protocol`), timeout, or close before welcome. A failed initial `connect()` does **not** auto-retry; call `connect()` again explicitly.

### `pushEvent({ type, text, meta?, tags? }): Promise<{ cursor }>`

Sends `push_event` and resolves with the stored cursor from the gateway `ack`. Rejects with `RemoteWorldError` carrying the gateway `code` (for example `forbidden` when the client lacks `event.push`, `bad_message` for invalid input/prefix, `timeout`, `disconnected`). In-flight pushes are rejected if the connection drops; they are not automatically re-sent.

### `subscribe(options, onEvent): Promise<Subscription>`

`options`: `{ cursor?: number, filter?: { source?: string, typePrefix?: string } }`.

- `cursor` omitted: start after the current latest event (no replay).
- `cursor: 0`: start from the beginning.
- `cursor: N`: resume with events whose cursor is greater than `N`.

Resolves once the gateway grants the subscription (`ack`); rejects with `RemoteWorldError` (`forbidden` without `event.read`, `bad_message`, `timeout`, `disconnected`). For every `event_batch`, the SDK awaits `onEvent(event)` for each event in order and then sends `ack { id, cursor: nextCursor }`. Listener exceptions are swallowed so the stream keeps flowing.

`Subscription` has `id`, `lastAckedCursor`, and `close()` (sends `unsubscribe` and stops delivery).

### `dropConnection(): void`

Diagnostics/test hook: closes the current socket **without** the intentional-close flag so the auto-reconnect path runs (including server-side pending-call resend and subscription resubscription).

### `close(): Promise<void>`

Intentional shutdown: stops reconnecting, rejects all in-flight `pushEvent`/`subscribe` requests and pending handshakes with `RemoteWorldError('closed')`, sends `unsubscribe` for active subscriptions, closes the socket, and resolves when the socket is closed (bounded wait).

## Reconnect semantics

1. After a successful `welcome`, any unexpected close (network drop, gateway restart, `dropConnection()`) schedules a reconnect with exponential backoff (`reconnectBaseMs * 2^n`, capped at `reconnectMaxMs`).
2. Each reconnect sends `hello` again with the same client identity/tools. The gateway replies `welcome`, then re-sends every still-pending `tool_call` with the same id.
3. On `welcome` the client:
   - flushes any finished tool results that became ready while offline (`pendingSend`);
   - re-sends `subscribe` for every active subscription from its `lastAckedCursor` (or the originally requested cursor if it was given; otherwise from the gateway's current latest).
4. Fatal handshake errors (`unauthorized`, `unsupported_protocol`) stop the reconnect loop. Call `connect()` again after fixing credentials/configuration.
5. `close()` disables reconnection.

## Idempotency and delivery caveats

- **Tool call dedupe (in-memory):** tool calls are deduped by gateway `callId`. The first `tool_call` runs the handler once; duplicate or re-sent `tool_call` frames (including after reconnect) re-send the cached result and never re-run the handler. If the handler is still running, its single result is sent when it finishes. Results are cached in memory (up to 512 completed calls, oldest evicted) and are **lost on client process restart** — after a restart the gateway's re-sent call would be executed as a new call.
- **At-least-once subscriptions:** the client resumes from the last acked cursor, so events are never skipped after a reconnect, but events in an unacknowledged batch may be delivered again. Consumers should dedupe by `cursor` (and handle async `onEvent` in order; the SDK serializes batches per subscription).
- **`pushEvent` is not retried:** a push that was in flight when the socket dropped rejects with `disconnected`; retrying is the caller's decision.
- **Cursor omitted + early disconnect:** if a subscription was created without `cursor` and the connection drops before any batch is acknowledged, the resubscribe also omits `cursor`, so events that arrived during the gap are not replayed. Pass an explicit cursor when gap-free delivery matters.

## Prototype limits

- Protocol v0 only; tool result `blobs` are accepted in the handler return type but not transmitted (frames carry `text`/`error` only).
- No persistent idempotency cache, no offline queue for tool calls (they are awaited live by the gateway), no browser-specific transport fallback, no message compression.
- Tokens are passed in `hello` over the WebSocket (use `ws://` only on loopback/trusted networks or terminate TLS yourself).
- Subscription handling relies on the gateway's additive grant `ack`; it is implemented by the sibling `cortico-world-remote` gateway in this monorepo.
