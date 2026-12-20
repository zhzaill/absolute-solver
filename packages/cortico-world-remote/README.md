# cortico-world-remote

Cortico API 6 **World gateway** for the Remote World prototype ([Pal-AI-Lab/Cortico#513](https://github.com/Pal-AI-Lab/Cortico/issues/513)).

External apps and devices connect to this World over WebSocket, register tools in `hello`, push events into Cortico with `push_event`, and subscribe to Cortico's event store with `subscribe`. Registered tools become **first-class Cortico tools** named `${toolPrefix}${clientId}_${toolName}` — they appear in `world.tools()` with the client's description and JSON Schema and are callable by the model without any generic dispatcher tool.

This is an early prototype (protocol v0). It is intentionally small and has the limitations listed at the end.

## Install

```sh
npm install cortico-world-remote
```

Requires Node.js ≥ 22 and a Cortico API 6 host that loads it as a World. The companion TypeScript client is [`remote-world-client`](https://github.com/zhzaill/absolute-solver/tree/main/packages/remote-world-client#readme).

## Configuration (`worlds.remote`)

| Key | Default | Validation |
| --- | --- | --- |
| `enabled` | `false` | boolean |
| `bind` | `'127.0.0.1'` | non-empty string |
| `port` | `17901` | integer 0–65535 (`0` = ephemeral, for tests) |
| `clients` | `[]` | array of `{ clientId, token, scopes }` |
| `toolPrefix` | `'rw_'` | `^[a-zA-Z0-9_]*$`, ≤ 32 chars |
| `eventPrefix` | `'remote.'` | non-empty string, ≤ 64 chars |
| `callTimeoutMs` | `5000` | integer 1–600000 |
| `subscribePollMs` | `200` | integer 10–60000 |
| `heartbeatMs` | `15000` | `0` (disabled) or integer 50–600000 |

Client validation: `clientId` must match `^[a-zA-Z0-9_]+$` (≤ 64 chars) and be unique; `token` must be a non-empty string (≤ 512 chars) and unique across clients; `scopes` must be a subset of `tools`, `event.push`, `event.read` (duplicates rejected). Config validation errors never echo tokens. Tokens are stored as plain configuration values in this prototype — do not reuse production secrets and do not enable this on an untrusted network.

### Scopes

- `tools` — the client's `hello.tools` are exposed through `world.tools()` and may be called by the model. Without this scope the declared tools are ignored.
- `event.push` — allows `push_event` (stored via `host.pushEvent`). Without it the gateway replies `{ ok:false, code:'forbidden' }` and never calls the host.
- `event.read` — allows `subscribe` / `unsubscribe`. Without it the gateway replies `{ ok:false, code:'forbidden' }`.

## World API

Default export (also named `REMOTE_WORLD`) is a Cortico API 6 `WorldDefinition`:

- `id: 'remote'`, `label: 'Remote World'`
- `defaults()`, `preflight(ctx)`, `configOptions()`
- `describe: { tools: [], events: [] }` — static self-description is empty because tools and event types are dynamic. Cortico may log undeclared names; that is expected.
- `create(ctx)` returns `RemoteWorld`.

`RemoteWorld` implements `id`, `envPromptVars()`, `tools()`, `webUi(language?)`, `start(host)`, `stop()`. Tests also use:

- `world.port` — actual bound port (useful with `port: 0`), `null` before start/after stop.
- `world.url` — `ws://<bind>:<port>`, `null` before start/after stop.
- `world.auditLog()` — copy of the bounded in-memory audit ring (see **Audit trail** below). Not exposed as a model tool.

Dynamic tools: `world.tools()` returns one `ToolDef` per tool of every currently connected client granted `tools`:

```js
{
  name: `${toolPrefix}${clientId}_${toolName}`, // e.g. rw_alpha_echo
  tags: ['act'],
  description,   // from hello
  parameters,    // JSON Schema object from hello (cloned)
  handler: async (args, ctx) => callRemoteTool(clientId, toolName, args, ctx),
}
```

The handler uses `ctx.signal` for cancellation and `ctx.callId` for local correlation when provided. It resolves to `{ text, blobs? }` on success or `{ text, failed: true }` on timeout, abort, explicit client failure, offline client, or gateway stop. Successful outcomes carry `blobs` as Cortico API 6 `BlobInput[]` (`{ bytes: Buffer, mime, name?, fallbackText }`) when the client returned blobs.

## Protocol v0

JSON text frames over one WebSocket. Maximum frame payload is **4 MiB** (`ws` `maxPayload`; enough for the blob budget plus JSON overhead); binary frames are rejected with `bad_message`. Any malformed frame yields `{ type:'error', code:'bad_message', message }` and never crashes the gateway.

Message size sanity caps: `event.text` ≤ 64 KiB chars, `event.meta` ≤ 64 KiB JSON, tool argument JSON ≤ 256 KiB, tool result text ≤ 256 KiB chars, tool description ≤ 4000 chars, parameters JSON ≤ 64 KiB, max 64 tools per client, max 16 subscriptions per connection, ids ≤ 120 chars (tool_result ids ≤ 200). Blob caps (per message: max 8 blobs, each ≤ 1 MiB decoded, total ≤ 2 MiB decoded; see **Blobs**).

### Client → server

| `type` | Fields | Notes |
| --- | --- | --- |
| `hello` | `protocol: 1, clientId, token, label?, tools?: [{ name, description, parameters }]` | Must be the first frame. Failure replies `error` with `unauthorized`, `unsupported_protocol`, `bad_message`, `duplicate_tool`, … and closes. A repeat `hello` on an authenticated socket gets `error bad_message` and is ignored. |
| `tool_result` | `id, ok, text?, error?, blobs?` | Matched by `id` for the authenticated client. Unknown ids and duplicates after completion are ignored. `blobs` is only accepted when `ok: true`; on `ok: false` blobs are ignored. |
| `push_event` | `id, idempotencyKey?, event: { type, text, meta?, tags?, blobs? }` | Requires `event.push`; `event.type` must start with `eventPrefix`; `tags` ⊆ `snapshot`,`speak`; `idempotencyKey` (optional) is a non-empty string ≤ 120 chars. Success: `ack { id, ok:true, cursor }`. Forbidden/validation/host failure: `ack { id, ok:false, code, error }`. A missing/invalid `id` gets an `error bad_message` frame. |
| `subscribe` | `id, cursor?, filter?: { source?, typePrefix? }` | Requires `event.read`. `cursor` omitted starts after the current latest (no replay); `cursor: 0` replays from the beginning; `cursor: N` resumes with events after N. Grant: `ack { id, ok:true }`; denial/validation: `ack { id, ok:false, code, error }`. |
| `unsubscribe` | `id` | Stops polling; replies `ack { id, ok:true }`. |
| `ack` | `id, cursor` | Acknowledges a subscription batch; the gateway tracks the last acked cursor per subscription for logging/diagnostics. Not replied to. |
| `pong` | `id` | Heartbeat reply to `ping` with the same `id`. Unknown ids and malformed pongs are ignored (not an error). |

### Server → client

| `type` | Fields | Notes |
| --- | --- | --- |
| `welcome` | `protocol: 1, clientId, scopes, actualPort` | Sent after accepted `hello`; pending tool calls follow immediately. |
| `error` | `code, message, id?` | Protocol/frame errors; `id` is echoed when the offending frame carried one. Hello failures close the socket. |
| `tool_call` | `id, tool, args, deadlineMs` | `deadlineMs` is the absolute epoch-ms deadline. The same `id` is re-sent after reconnect until resolved, timed out, cancelled, or shut down. |
| `tool_cancel` | `id, reason` | Cancels a pending call. `reason` is `timeout`, `aborted`, or `shutdown`. The client must stop work (abort the handler `AbortSignal`), send no `tool_result` for that id, and drop cached results; late `tool_result` frames for the id are ignored by the gateway. |
| `ping` | `id` | Heartbeat probe sent every `heartbeatMs` after authentication; reply `pong { id }`. |
| `event_batch` | `id, events: [{ cursor, type, source, ts, text, meta?, tags? }], nextCursor` | Only non-empty batches are sent. `nextCursor` is the cursor of the last event in the batch; the client acks it. |
| `ack` | `id, ok, cursor?` or `id, ok:false, code, error` | Correlates `push_event`, `subscribe` grant and `unsubscribe` by client-chosen `id`. |

### Connection, reconnect, and pending tool calls

- A connection must send a valid `hello` within **10 s**, otherwise the gateway sends `error handshake_timeout` and closes (4008).
- If a client connects again with the same `clientId` while an old connection exists, the old socket is closed with code **4001** reason **`replaced`** and the new connection is bound. Pending tool calls are **not** dropped.
- After `welcome`, the gateway re-sends every still-pending `tool_call` for that `clientId` with the **same `id`, `tool`, `args`, `deadlineMs`**. The client is expected to dedupe by `id` and return the cached result without re-executing side effects.
- A pending call fails with a failed receipt when `callTimeoutMs` elapses, when the client answers `ok:false`, when the Cortico tool context's `signal` aborts, or when the gateway stops. If the client is offline when the tool handler is invoked, the handler fails immediately with a clear receipt and no call is queued.
- Tools are visible in `world.tools()` only while a client with scope `tools` is connected.

### Tool cancellation

The gateway's tool handlers forward the Cortico `ToolCallContext` (`ctx.signal`, an `AbortSignal`) into `callRemoteTool`. Cancellation works as follows:

- **Timeout:** when `callTimeoutMs` elapses the gateway sends `{ type: 'tool_cancel', id, reason: 'timeout' }` to the client's current socket, removes the pending entry, and resolves the World handler with `{ text, failed: true }` saying the call timed out and was cancelled. A late `tool_result` for that id is ignored. A cancelled call is **not** re-sent after reconnect.
- **Abort:** when `ctx.signal` aborts while pending, the gateway sends `tool_cancel` with reason `'aborted'`, removes the pending entry, and resolves the handler failed. If the signal is already aborted before the call is sent, the handler fails immediately without sending a `tool_call`; if the call already resolved, abort is a no-op.
- **Shutdown:** `stop()` sends `tool_cancel` reason `'shutdown'` for every pending call, then resolves them failed as before.
- Reconnect re-sends only calls that are still pending; cancelled entries are already removed.

### Event push

`push_event` calls `host.pushEvent({ type, ts, source: 'remote', text, meta?, tags?, blobs? })` with host defaults for `origin` (external) and trigger; the returned envelope's `cursor` is sent back in the `ack`. `push_event` frames are serialized per connection so cursor assignment follows send order. `event.blobs` are validated and converted to Cortico API 6 `BlobInput[]` (`{ bytes: Buffer, mime, name?, fallbackText }`) before calling the host; a `tool_result` with `ok:true` and `blobs` yields the same `BlobInput[]` in the World handler's `{ text, blobs }` outcome.

### Blobs (wire format and caps)

Blob wire format: `{ mime: 'type/subtype', dataBase64: string, name?: string, fallbackText?: string }`.

- `mime` must match `type/subtype` (no parameters; ≤ 200 chars).
- `dataBase64` must be strict standard padded base64 (length multiple of 4, `=` only at the end); invalid input is rejected with a clear `bad_message` error.
- Caps per message: at most **8 blobs**, each **≤ 1 MiB decoded**, and **≤ 2 MiB decoded in total**.
- `name` (optional) is a non-empty string ≤ 200 chars; `fallbackText` (optional) is a non-empty string ≤ 4000 chars and defaults to `name || mime` when omitted.
- Blobs on a failed `tool_result` (`ok:false`) or a cancelled call are ignored.
- `event_batch` frames do not serialize stored `blobs`; blobs attach to tool results and stored events only.

### Push-event idempotency

`push_event.idempotencyKey` is an optional non-empty string of at most 120 chars. The gateway keeps a bounded in-memory per-client cache (256 entries, key → `{ cursor }`, oldest evicted) keyed by `clientId` + key:

- A duplicate `push_event` with the same key returns the cached `ack { ok:true, cursor }` (same cursor) without calling `host.pushEvent` again; the event payload is not compared against the cached one.
- Only successful host pushes are cached. Scope denials, validation failures, and host errors are not cached, so a later retry with the same key can succeed.
- The cache survives reconnects for the same clientId, but it is in-memory only: entries are lost on gateway `stop()`/restart.

### Heartbeat / liveness

After a connection is authenticated (`welcome` sent), the gateway sends `{ type: 'ping', id }` every `heartbeatMs` (default 15000 ms; `0` disables heartbeats). The client replies `{ type: 'pong', id }`.

- If a ping is not answered before the next ping tick (about two intervals total), the gateway closes the socket with code **4009** reason **`heartbeat_timeout`** and cleans the connection up like a normal close (subscriptions stop, the record is removed, and pending tool calls stay for reconnect).
- Unknown ping ids and malformed pongs are ignored without error; a valid pong clears the pending ping.
- All heartbeat timers are cleared on socket close, replacement, and `stop()`.
- New connections are not pinged until they authenticate; the gateway owns liveness, so clients only need to answer pings.

### Subscriptions and cursor semantics (at-least-once)

While a connection lives, each subscription polls the Cortico host store every `subscribePollMs` using `host.store.range({ fromCursor, toCursor, limit })`. The gateway bounds its request window to 200 cursors so the real store's newest-N limit behavior can never skip early events. Filtered-out events still advance the internal scan position and are never sent.

`nextCursor` is always the cursor of the last event sent in the batch. After a reconnect the client re-subscribes from its last acked cursor, so events are delivered **at least once**: duplicates can occur if a connection drops between send and ack, but no event is skipped. Subscriptions and their poll timers end with the connection. The client-side `ack` is tracked for diagnostics; delivery is not ack-gated in v0.

The additive `ack { id, ok:true }` on a granted `subscribe` lets SDKs resolve `subscribe()` after scope/validation checks; it is not a delivery acknowledgement.

### Audit trail

The gateway keeps a bounded in-memory audit ring of **200** entries (oldest evicted), readable with `world.auditLog()` (returns defensive copies, not exposed as a model tool):

- `{ at, kind: 'catalog', tools: [exposed tool names], clients: [{ clientId, scopes, tools }] }` — recorded on **every** `world.tools()` call (no dedupe; `envPromptVars()` and `webUi()` do not record). Each client entry's `tools` lists the raw tool names that client contributes (empty when the client lacks the `tools` scope).
- `{ at, kind: 'denied', clientId, action, requiredScope }` — recorded when a client attempts an operation without the required scope without changing the denial behavior: `push_event` without `event.push`, `subscribe` without `event.read`, and `hello` tool declarations ignored because `tools` is missing (`action: 'hello.tools'`).
- `{ kind: 'call', at, clientId, tool, hostCallId, wireId, sends, status, endedAt, lateAt }` — one entry per handler invocation, updated in place. No arguments, results, errors, attachments, scopes or credentials are copied into these entries. A host ID is local to a session, **not** a deduplication key and never forwarded. Optional or invalid IDs are `null` (allowed: 1–128 ASCII letters, digits, `_ . : -`, excluding configured tokens).

`webUi()` includes a small badge showing the last audit entry's kind and time (`none` before any entry). The ring persists for the lifetime of the `RemoteWorld` instance (not persisted across process restarts).

### Operator view (gateway 0.2.0)

Open **Remote World → Tool calls**. The host's read-only panel method `calls/snapshot` returns `{ version: 1, calls: [...] }`. Only the last 48 calls by start time are retained here (newest first), independently of catalog reads. This method is not available over the remote socket or as a model tool. The panel uses Coo's WebUI access boundary; only expose that UI to trusted operators. No Solver installation is required.

- `pending` → `succeeded` / `failed` (client reply), `timeout`, `cancelled` or `shutdown`. Attempts rejected before dispatch (`offline`, `invalid_args`, pre-aborted `cancelled`) have no wire ID. `sends` counts successful local socket writes, not remote executions. Reconnect reuses the wire ID and original deadline.
- `at`, `endedAt` and `lateAt` are ISO timestamps; missing timestamps are `null`. The first valid reply from the same authenticated client after cancellation, timeout or shutdown only sets `lateAt` while the call is retained. Other duplicates, malformed frames, unknown or evicted IDs cannot create records or change outcomes. Neither a receipt nor cancellation confirms a physical action.
- `test/calls.test.mjs` covers the panel contract, isolation, retention, redaction, resend, cancellation and late replies with loopback sockets. The WebSocket protocol and SDK are unchanged.

## Usage sketch (inside Cortico)

```json
{
  "worlds": {
    "remote": {
      "enabled": true,
      "bind": "127.0.0.1",
      "port": 17901,
      "clients": [
        { "clientId": "alpha", "token": "replace-me", "scopes": ["tools", "event.push", "event.read"] }
      ]
    }
  }
}
```

A client connects to `ws://127.0.0.1:17901` (or the configured port) and sends `hello` with its tools; Cortico's next session prefix build sees those tools as `rw_alpha_<tool>`. See the sibling package [`remote-world-client`](../remote-world-client/README.md) for a TypeScript SDK.

## Limits of this prototype

- **Tool catalog refresh:** first-class tools are dynamic, but Cortico's model only sees a changed catalog after the session system prefix is rebuilt/reloaded. Newly connected/disconnected clients' tools do not hot-patch an in-flight conversation (per #513).
- **No Memory/Speech:** this World only exposes tools and events; it does not implement Memory or Speech.
- **Subscriptions are polling-based:** latency is bounded by `subscribePollMs`; there is no server push into subscriptions and no cursor persistence across gateway restarts.
- **Pending tool calls and idempotency are in-memory:** a gateway restart drops pending calls (the waiting handlers receive failed receipts) and the push idempotency cache; pending call state and idempotency keys are not persisted.
- **Plain tokens in config:** prototype only; tokens are read from `worlds.remote.clients[].token`, not from `ctx.secret`. Never log or commit real secrets.
- **One active connection per clientId:** a second connection replaces the first; there is no multiplexing of multiple sockets for the same client.
- **Limits:** event pushed from clients must start with `eventPrefix`; filters support only `source` and `typePrefix`; `describe` is empty; event tags are limited to Cortico's `snapshot`/`speak`; blobs are limited to 8 per message, 1 MiB each, 2 MiB total decoded, and are not serialized in `event_batch`; the audit ring holds 200 entries and the per-client idempotency cache 256 keys; no automatic retry/offline queue for pushes or calls beyond the pending-call reconnect resend.
- **TLS/auth hardening:** no TLS termination or rate limiting; run it on loopback or a trusted network behind your own proxy.

## Tests

```powershell
node --test packages/cortico-world-remote/test/*.test.mjs
```

Covers config validation (including `heartbeatMs`), auth failures (`unauthorized`, `unsupported_protocol`), tool registration/naming and round-trips, timeout/abort/stop tool cancellation with `tool_cancel` and late-result suppression, reconnect replacement with pending-call resend and duplicate-result suppression, `push_event` with scope denial, prefix validation and blobs, `tool_result` blobs and blob validation caps, heartbeat ping/pong and 4009 `heartbeat_timeout`, audit catalog snapshots/denials/bounded ring, push idempotency dedupe/reconnect/failure behavior, subscription polling/filter/cursor start and scope denial, malformed frame resilience, and the World API shape (`webUi`, `envPromptVars`, `describe`, `auditLog`).
