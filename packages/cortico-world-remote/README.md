# cortico-world-remote

Cortico API 6 **World gateway** for the Remote World prototype ([Pal-AI-Lab/Cortico#513](https://github.com/Pal-AI-Lab/Cortico/issues/513)).

External apps and devices connect to this World over WebSocket, register tools in `hello`, push events into Cortico with `push_event`, and subscribe to Cortico's event store with `subscribe`. Registered tools become **first-class Cortico tools** named `${toolPrefix}${clientId}_${toolName}` — they appear in `world.tools()` with the client's description and JSON Schema and are callable by the model without any generic dispatcher tool.

This is an early prototype (protocol v0). It is intentionally small and has the limitations listed at the end.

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

`RemoteWorld` implements `id`, `envPromptVars()`, `tools()`, `webUi(language?)`, `start(host)`, `stop()`. Tests also use two getters:

- `world.port` — actual bound port (useful with `port: 0`), `null` before start/after stop.
- `world.url` — `ws://<bind>:<port>`, `null` before start/after stop.

Dynamic tools: `world.tools()` returns one `ToolDef` per tool of every currently connected client granted `tools`:

```js
{
  name: `${toolPrefix}${clientId}_${toolName}`, // e.g. rw_alpha_echo
  tags: ['act'],
  description,   // from hello
  parameters,    // JSON Schema object from hello (cloned)
  handler: async (args) => callRemoteTool(...),
}
```

The handler resolves to `{ text }` on success or `{ text, failed: true }` on timeout, explicit client failure, offline client, or gateway stop. Tool names in `hello` must also match `^[a-zA-Z0-9_]+$`.

## Protocol v0

JSON text frames over one WebSocket. Maximum frame payload is 1 MiB (`ws` `maxPayload`); binary frames are rejected with `bad_message`. Any malformed frame yields `{ type:'error', code:'bad_message', message }` and never crashes the gateway.

Message size sanity caps: `event.text` ≤ 64 KiB chars, `event.meta` ≤ 64 KiB JSON, tool argument JSON ≤ 256 KiB, tool result text ≤ 256 KiB chars, tool description ≤ 4000 chars, parameters JSON ≤ 64 KiB, max 64 tools per client, max 16 subscriptions per connection, ids ≤ 120 chars (tool_result ids ≤ 200).

### Client → server

| `type` | Fields | Notes |
| --- | --- | --- |
| `hello` | `protocol: 1, clientId, token, label?, tools?: [{ name, description, parameters }]` | Must be the first frame. Failure replies `error` with `unauthorized`, `unsupported_protocol`, `bad_message`, `duplicate_tool`, … and closes. A repeat `hello` on an authenticated socket gets `error bad_message` and is ignored. |
| `tool_result` | `id, ok, text?, error?` | Matched by `id` for the authenticated client. Unknown ids and duplicates after completion are ignored. |
| `push_event` | `id, event: { type, text, meta?, tags? }` | Requires `event.push`; `event.type` must start with `eventPrefix`; `tags` ⊆ `snapshot`,`speak`. Success: `ack { id, ok:true, cursor }`. Forbidden/validation/host failure: `ack { id, ok:false, code, error }`. A missing/invalid `id` gets an `error bad_message` frame. |
| `subscribe` | `id, cursor?, filter?: { source?, typePrefix? }` | Requires `event.read`. `cursor` omitted starts after the current latest (no replay); `cursor: 0` replays from the beginning; `cursor: N` resumes with events after N. Grant: `ack { id, ok:true }`; denial/validation: `ack { id, ok:false, code, error }`. |
| `unsubscribe` | `id` | Stops polling; replies `ack { id, ok:true }`. |
| `ack` | `id, cursor` | Acknowledges a subscription batch; the gateway tracks the last acked cursor per subscription for logging/diagnostics. Not replied to. |

### Server → client

| `type` | Fields | Notes |
| --- | --- | --- |
| `welcome` | `protocol: 1, clientId, scopes, actualPort` | Sent after accepted `hello`; pending tool calls follow immediately. |
| `error` | `code, message, id?` | Protocol/frame errors; `id` is echoed when the offending frame carried one. Hello failures close the socket. |
| `tool_call` | `id, tool, args, deadlineMs` | `deadlineMs` is the absolute epoch-ms deadline. The same `id` is re-sent after reconnect until resolved or timed out. |
| `event_batch` | `id, events: [{ cursor, type, source, ts, text, meta?, tags? }], nextCursor` | Only non-empty batches are sent. `nextCursor` is the cursor of the last event in the batch; the client acks it. |
| `ack` | `id, ok, cursor?` or `id, ok:false, code, error` | Correlates `push_event`, `subscribe` grant and `unsubscribe` by client-chosen `id`. |

### Connection, reconnect, and pending tool calls

- A connection must send a valid `hello` within **10 s**, otherwise the gateway sends `error handshake_timeout` and closes (4008).
- If a client connects again with the same `clientId` while an old connection exists, the old socket is closed with code **4001** reason **`replaced`** and the new connection is bound. Pending tool calls are **not** dropped.
- After `welcome`, the gateway re-sends every still-pending `tool_call` for that `clientId` with the **same `id`, `tool`, `args`, `deadlineMs`**. The client is expected to dedupe by `id` and return the cached result without re-executing side effects.
- A pending call fails with a failed receipt when `callTimeoutMs` elapses, when the client answers `ok:false`, or when the gateway stops. If the client is offline when the tool handler is invoked, the handler fails immediately with a clear receipt and no call is queued.
- Tools are visible in `world.tools()` only while a client with scope `tools` is connected.

### Event push

`push_event` calls `host.pushEvent({ type, ts, source: 'remote', text, meta?, tags? })` with host defaults for `origin` (external) and trigger; the returned envelope's `cursor` is sent back in the `ack`. `push_event` frames are serialized per connection so cursor assignment follows send order.

### Subscriptions and cursor semantics (at-least-once)

While a connection lives, each subscription polls the Cortico host store every `subscribePollMs` using `host.store.range({ fromCursor, toCursor, limit })`. The gateway bounds its request window to 200 cursors so the real store's newest-N limit behavior can never skip early events. Filtered-out events still advance the internal scan position and are never sent.

`nextCursor` is always the cursor of the last event sent in the batch. After a reconnect the client re-subscribes from its last acked cursor, so events are delivered **at least once**: duplicates can occur if a connection drops between send and ack, but no event is skipped. Subscriptions and their poll timers end with the connection. The client-side `ack` is tracked for diagnostics; delivery is not ack-gated in v0.

The additive `ack { id, ok:true }` on a granted `subscribe` lets SDKs resolve `subscribe()` after scope/validation checks; it is not a delivery acknowledgement.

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
- **Pending tool calls are in-memory:** a gateway restart drops them (the waiting handlers receive failed receipts); pending call state is not persisted.
- **Plain tokens in config:** prototype only; tokens are read from `worlds.remote.clients[].token`, not from `ctx.secret`. Never log or commit real secrets.
- **One active connection per clientId:** a second connection replaces the first; there is no multiplexing of multiple sockets for the same client.
- **Limits:** event pushed from clients must start with `eventPrefix`; filters support only `source` and `typePrefix`; `describe` is empty; event tags are limited to Cortico's `snapshot`/`speak`; tool result `blobs` are not part of protocol v0 (text only).
- **TLS/auth hardening:** no TLS termination or rate limiting; run it on loopback or a trusted network behind your own proxy.

## Tests

```powershell
node --test packages/cortico-world-remote/test/*.test.mjs
```

Covers config validation, auth failures (`unauthorized`, `unsupported_protocol`), tool registration/naming and round-trips, timeout and offline failures, reconnect replacement with pending-call resend and duplicate-result suppression, `push_event` with scope denial and prefix validation, subscription polling/filter/cursor start and scope denial, malformed frame resilience, and the World API shape (`webUi`, `envPromptVars`, `describe`).
