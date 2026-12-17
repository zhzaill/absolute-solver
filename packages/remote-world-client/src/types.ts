/** Public types for the Remote World client SDK (protocol v0). */

export type RemoteScope = 'tools' | 'event.push' | 'event.read';

export interface RemoteWorldClientOptions {
  /** Gateway WebSocket URL, e.g. `ws://127.0.0.1:17901`. */
  url: string;
  /** Client id matching `^[a-zA-Z0-9_]+$` configured on the gateway. */
  clientId: string;
  /** Shared token for this clientId. Never logged by the SDK. */
  token: string;
  /** Optional human-readable label sent in `hello`. */
  label?: string;
  /** Auto-reconnect after an unexpected close (default true). */
  reconnect?: boolean;
  /** First reconnect delay; doubles per failed attempt (default 250 ms). */
  reconnectBaseMs?: number;
  /** Upper bound for reconnect delay (default 5000 ms). */
  reconnectMaxMs?: number;
  /** Handshake timeout for connect()/reconnect (default 10000 ms). */
  connectTimeoutMs?: number;
}

export interface RemoteToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface RemoteToolCallContext {
  /** Gateway-assigned call id; stable across reconnects. */
  callId: string;
  /** Absolute epoch milliseconds after which the gateway fails the call. */
  deadlineMs?: number;
  /** Aborted when the gateway cancels this call (`tool_cancel`: timeout/aborted/shutdown). */
  signal: AbortSignal;
}

/**
 * A blob accepted from SDK callers. Supply exactly one of:
 * - `dataBase64`: standard padded base64 (validated strictly, <= 1 MiB decoded);
 * - `bytes`: raw bytes (encoded to base64 on the wire, <= 1 MiB).
 * `mime` must be `type/subtype`; `name` is optional; `fallbackText` defaults to
 * `name || mime` on the gateway. At most 8 blobs / 2 MiB decoded per message.
 */
export type RemoteBlobInput =
  | {
      mime: string;
      name?: string;
      fallbackText?: string;
      dataBase64: string;
      bytes?: never;
    }
  | {
      mime: string;
      name?: string;
      fallbackText?: string;
      bytes: Uint8Array;
      dataBase64?: never;
    };

export interface RemoteToolResultObject {
  text: string;
  /** Blobs attached to a successful tool result (ignored when `failed` is true). */
  blobs?: RemoteBlobInput[];
  /** When true, sends a failed tool result with `text` as the error message. */
  failed?: boolean;
}

/** Handler return: a plain string or `{ text, blobs?, failed? }`. */
export type RemoteToolResult = string | RemoteToolResultObject;

export type RemoteToolHandler = (
  args: Record<string, unknown>,
  ctx?: RemoteToolCallContext,
) => RemoteToolResult | Promise<RemoteToolResult>;

export interface RemoteWorldEventInput {
  type: string;
  text: string;
  meta?: Record<string, unknown>;
  tags?: string[];
  /** Optional blobs attached to the stored event (same shape/limits as tool result blobs). */
  blobs?: RemoteBlobInput[];
  /**
   * Optional idempotency key (1–120 chars). A retry with the same key returns
   * the cached cursor without pushing again. If omitted, the SDK generates a
   * fresh key per call; pass an explicit key if you want caller retries to dedupe.
   */
  idempotencyKey?: string;
}

export interface RemoteWorldEvent {
  cursor: number;
  type: string;
  source: string;
  ts: string;
  text: string;
  meta?: Record<string, unknown>;
  tags?: string[];
}

export interface RemoteEventFilter {
  source?: string;
  typePrefix?: string;
}

export interface RemoteSubscribeOptions {
  /** Resume cursor (exclusive): events after this cursor are delivered. Omit to start after current latest. */
  cursor?: number;
  filter?: RemoteEventFilter;
}

export type RemoteEventListener = (event: RemoteWorldEvent) => void | Promise<void>;

export interface Subscription {
  readonly id: string;
  /** Last cursor acknowledged to the gateway (or the initially requested cursor before any batch). */
  readonly lastAckedCursor: number | undefined;
  /** Stop receiving events and send `unsubscribe`. */
  close(): void;
}

export interface PushEventReceipt {
  cursor: number;
}

/** Error carrying a protocol error code (`forbidden`, `bad_message`, `timeout`, `disconnected`, …). */
export class RemoteWorldError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteWorldError';
    this.code = code;
  }
}
