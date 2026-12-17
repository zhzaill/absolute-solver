/**
 * Remote World protocol v0 message validation and decoding helpers.
 * Shared by the gateway; no Node-only APIs except Buffer.byteLength (Node >= 22).
 */

export const PROTOCOL_VERSION = 1;
// A message may carry up to 2 MiB of decoded blobs (~2.67 MiB base64) plus
// JSON overhead, so the frame cap is larger than the blob budget.
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const HELLO_TIMEOUT_MS = 10_000;
export const MAX_ID_LENGTH = 120;
export const MAX_LABEL_LENGTH = 120;
export const MAX_TOOLS_PER_CLIENT = 64;
export const MAX_TOOL_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 4000;
export const MAX_SCHEMA_CHARS = 64 * 1024;
export const MAX_TEXT_CHARS = 64 * 1024;
export const MAX_META_BYTES = 64 * 1024;
export const MAX_ARGS_BYTES = 256 * 1024;
export const MAX_RESULT_CHARS = 256 * 1024;
export const MAX_ERROR_CHARS = 4000;
export const MAX_SUBSCRIPTIONS = 16;
export const MAX_SUBSCRIPTION_ID_LENGTH = 120;
export const POLL_BATCH_LIMIT = 200;

export const MAX_BLOBS_PER_MESSAGE = 8;
export const MAX_BLOB_BYTES = 1024 * 1024;
export const MAX_BLOBS_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_BLOB_MIME_LENGTH = 200;
export const MAX_BLOB_NAME_LENGTH = 200;
export const MAX_BLOB_FALLBACK_CHARS = 4000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 120;

export const TOOL_NAME_RE = /^[a-zA-Z0-9_]+$/;
export const EVENT_TAGS = Object.freeze(['snapshot', 'speak']);
export const MIME_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Strict-enough base64 check: standard alphabet only, length multiple of 4,
 * padding only at the end. Returns the decoded byte length or null when invalid.
 */
export function base64DecodedLength(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0) return null;
  if (!BASE64_RE.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * Validate an optional `blobs` array in the wire format
 * `{ mime, dataBase64, name?, fallbackText? }` and convert it to Cortico API 6
 * BlobInput objects `{ bytes: Buffer, mime, name?, fallbackText }`.
 * Caps: <= 8 blobs, each <= 1 MiB decoded, total <= 2 MiB decoded per message.
 * fallbackText defaults to `name || mime`.
 */
export function validateBlobs(rawBlobs, field = 'blobs') {
  if (rawBlobs === undefined) return { ok: true, blobs: undefined };
  if (!Array.isArray(rawBlobs)) {
    return { ok: false, error: `${field} must be an array of at most ${MAX_BLOBS_PER_MESSAGE} blobs` };
  }
  if (rawBlobs.length > MAX_BLOBS_PER_MESSAGE) {
    return { ok: false, error: `${field} supports at most ${MAX_BLOBS_PER_MESSAGE} blobs` };
  }
  const out = [];
  let total = 0;
  for (const [index, raw] of rawBlobs.entries()) {
    const path = `${field}[${index}]`;
    if (!isPlainObject(raw)) return { ok: false, error: `${path} must be an object` };
    for (const key of Object.keys(raw)) {
      if (key !== 'mime' && key !== 'dataBase64' && key !== 'name' && key !== 'fallbackText') {
        return { ok: false, error: `${path}.${key} is not a supported blob field` };
      }
    }
    const { mime, dataBase64, name, fallbackText } = raw;
    if (typeof mime !== 'string' || mime.length > MAX_BLOB_MIME_LENGTH || !MIME_RE.test(mime)) {
      return { ok: false, error: `${path}.mime must be a "type/subtype" string of at most ${MAX_BLOB_MIME_LENGTH} characters` };
    }
    if (typeof dataBase64 !== 'string') {
      return { ok: false, error: `${path}.dataBase64 must be a base64 string` };
    }
    const decodedLength = base64DecodedLength(dataBase64);
    if (decodedLength === null) {
      return { ok: false, error: `${path}.dataBase64 is not valid base64` };
    }
    if (decodedLength > MAX_BLOB_BYTES) {
      return { ok: false, error: `${path} exceeds ${MAX_BLOB_BYTES} bytes decoded` };
    }
    total += decodedLength;
    if (total > MAX_BLOBS_TOTAL_BYTES) {
      return { ok: false, error: `${field} exceeds ${MAX_BLOBS_TOTAL_BYTES} bytes decoded in total` };
    }
    if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > MAX_BLOB_NAME_LENGTH)) {
      return { ok: false, error: `${path}.name must be a non-empty string of at most ${MAX_BLOB_NAME_LENGTH} characters` };
    }
    if (fallbackText !== undefined && (typeof fallbackText !== 'string' || fallbackText.length === 0 || fallbackText.length > MAX_BLOB_FALLBACK_CHARS)) {
      return { ok: false, error: `${path}.fallbackText must be a non-empty string of at most ${MAX_BLOB_FALLBACK_CHARS} characters` };
    }
    out.push({
      bytes: Buffer.from(dataBase64, 'base64'),
      mime,
      ...(name !== undefined ? { name } : {}),
      fallbackText: fallbackText !== undefined ? fallbackText : (name !== undefined ? name : mime),
    });
  }
  return { ok: true, blobs: out };
}

/** Validate an optional `push_event.idempotencyKey` (non-empty string, <= 120 chars). */
export function validateIdempotencyKey(value) {
  if (value === undefined) return { ok: true, key: undefined };
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return { ok: false, error: `push_event.idempotencyKey must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters` };
  }
  return { ok: true, key: value };
}

/**
 * Validate `hello.tools` and return cloned descriptors. Tool names share the
 * clientId character set so `${toolPrefix}${clientId}_${toolName}` is a valid
 * Cortico tool name.
 */
export function validateHelloTools(value) {
  if (value === undefined) return { ok: true, tools: [] };
  if (!Array.isArray(value)) return { ok: false, code: 'bad_message', message: 'hello.tools must be an array' };
  if (value.length > MAX_TOOLS_PER_CLIENT) {
    return { ok: false, code: 'bad_message', message: `hello.tools supports at most ${MAX_TOOLS_PER_CLIENT} tools` };
  }
  const tools = [];
  const seen = new Set();
  for (const [index, raw] of value.entries()) {
    if (!isPlainObject(raw)) return { ok: false, code: 'bad_message', message: `hello.tools[${index}] must be an object` };
    const { name, description, parameters } = raw;
    if (typeof name !== 'string' || name.length > MAX_TOOL_NAME_LENGTH || !TOOL_NAME_RE.test(name)) {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].name must match ^[a-zA-Z0-9_]+$ and be at most ${MAX_TOOL_NAME_LENGTH} characters` };
    }
    if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].description must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters` };
    }
    if (!isPlainObject(parameters)) {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].parameters must be a JSON Schema object` };
    }
    let schemaText;
    try {
      schemaText = JSON.stringify(parameters);
    } catch {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].parameters must be JSON-serializable` };
    }
    if (typeof schemaText !== 'string' || schemaText.length > MAX_SCHEMA_CHARS) {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].parameters is too large or not JSON-serializable` };
    }
    if (seen.has(name)) return { ok: false, code: 'duplicate_tool', message: `Duplicate tool name in hello: ${name}` };
    seen.add(name);
    let clone;
    try {
      clone = JSON.parse(schemaText);
    } catch {
      return { ok: false, code: 'bad_message', message: `hello.tools[${index}].parameters must be JSON-serializable` };
    }
    tools.push({ name, description, parameters: clone });
  }
  return { ok: true, tools };
}

/**
 * Validate an incoming `push_event.event` payload against the configured
 * event prefix and length/JSON sanity caps. Returns a cloned, serializable
 * event ({ type, text, meta?, tags? }).
 */
export function validateRemoteEvent(raw, eventPrefix) {
  if (!isPlainObject(raw)) return { ok: false, error: 'event must be an object' };
  const { type, text, meta: rawMeta, tags: rawTags, blobs: rawBlobs } = raw;
  if (typeof type !== 'string' || type.length === 0 || type.length > 200) {
    return { ok: false, error: 'event.type must be a non-empty string of at most 200 characters' };
  }
  if (!type.startsWith(eventPrefix)) {
    return { ok: false, error: `event.type must start with "${eventPrefix}"` };
  }
  if (typeof text !== 'string') return { ok: false, error: 'event.text must be a string' };
  if (text.length > MAX_TEXT_CHARS) return { ok: false, error: `event.text exceeds ${MAX_TEXT_CHARS} characters` };

  let meta;
  if (rawMeta !== undefined) {
    if (!isPlainObject(rawMeta)) return { ok: false, error: 'event.meta must be a JSON object' };
    let metaText;
    try {
      metaText = JSON.stringify(rawMeta);
    } catch {
      return { ok: false, error: 'event.meta must be JSON-serializable' };
    }
    if (typeof metaText !== 'string') return { ok: false, error: 'event.meta must be JSON-serializable' };
    if (Buffer.byteLength(metaText, 'utf8') > MAX_META_BYTES) return { ok: false, error: `event.meta exceeds ${MAX_META_BYTES} bytes` };
    try {
      meta = JSON.parse(metaText);
    } catch {
      return { ok: false, error: 'event.meta must be JSON-serializable' };
    }
  }

  let tags;
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags) || rawTags.length > 8) return { ok: false, error: 'event.tags must be an array of at most 8 tags' };
    for (const tag of rawTags) {
      if (typeof tag !== 'string' || !EVENT_TAGS.includes(tag)) {
        return { ok: false, error: `event.tags may only contain: ${EVENT_TAGS.join(', ')}` };
      }
    }
    if (rawTags.length) tags = [...rawTags];
  }

  const parsedBlobs = validateBlobs(rawBlobs, 'event.blobs');
  if (!parsedBlobs.ok) return { ok: false, error: parsedBlobs.error };
  const blobs = parsedBlobs.blobs && parsedBlobs.blobs.length ? parsedBlobs.blobs : undefined;

  return {
    ok: true,
    event: {
      type,
      text,
      ...(meta !== undefined ? { meta } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(blobs !== undefined ? { blobs } : {}),
    },
  };
}

/** Validate a subscribe filter; only `source` and `typePrefix` are supported. */
export function validateFilter(raw) {
  if (raw === undefined || raw === null) return { ok: true, filter: null };
  if (!isPlainObject(raw)) return { ok: false, error: 'subscribe.filter must be an object' };
  for (const key of Object.keys(raw)) {
    if (key !== 'source' && key !== 'typePrefix') return { ok: false, error: `subscribe.filter.${key} is not supported` };
  }
  const filter = {};
  if (raw.source !== undefined) {
    if (typeof raw.source !== 'string' || raw.source.length === 0 || raw.source.length > 120) {
      return { ok: false, error: 'subscribe.filter.source must be a non-empty string of at most 120 characters' };
    }
    filter.source = raw.source;
  }
  if (raw.typePrefix !== undefined) {
    if (typeof raw.typePrefix !== 'string' || raw.typePrefix.length > 200) {
      return { ok: false, error: 'subscribe.filter.typePrefix must be a string of at most 200 characters' };
    }
    filter.typePrefix = raw.typePrefix;
  }
  return { ok: true, filter: Object.keys(filter).length ? filter : null };
}

export function matchesFilter(filter, event) {
  if (!filter) return true;
  if (filter.source !== undefined && event.source !== filter.source) return false;
  if (filter.typePrefix !== undefined) {
    if (typeof event.type !== 'string' || !event.type.startsWith(filter.typePrefix)) return false;
  }
  return true;
}

/** Shape one stored event for the wire (drops internal fields such as run/origin). */
export function serializeStoredEvent(event) {
  if (!isPlainObject(event)) return null;
  if (!Number.isInteger(event.cursor) || event.cursor < 0) return null;
  const out = {
    cursor: event.cursor,
    type: typeof event.type === 'string' ? event.type : '',
    source: typeof event.source === 'string' ? event.source : '',
    ts: typeof event.ts === 'string' ? event.ts : '',
    text: typeof event.text === 'string' ? event.text : '',
  };
  if (event.meta !== undefined) out.meta = event.meta;
  if (Array.isArray(event.tags) && event.tags.length) out.tags = event.tags;
  return out;
}

/**
 * Validate a `tool_result` frame.
 * Returns `{ ok: true, result: { id, succeeded, text?, error?, blobs? } }`
 * where `blobs` are BlobInput objects (only on successful results) or
 * `{ ok: false, error }`. Blobs on failed results are ignored.
 */
export function validateToolResult(message) {
  const { id, ok, text, error, blobs } = message;
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) {
    return { ok: false, error: 'tool_result.id must be a non-empty string of at most 200 characters' };
  }
  if (typeof ok !== 'boolean') return { ok: false, error: 'tool_result.ok must be a boolean' };
  if (ok) {
    if (text !== undefined && typeof text !== 'string') return { ok: false, error: 'tool_result.text must be a string' };
    if (typeof text === 'string' && text.length > MAX_RESULT_CHARS) {
      return { ok: false, error: `tool_result.text exceeds ${MAX_RESULT_CHARS} characters` };
    }
    const parsedBlobs = validateBlobs(blobs, 'tool_result.blobs');
    if (!parsedBlobs.ok) return { ok: false, error: parsedBlobs.error };
    return {
      ok: true,
      result: {
        id,
        succeeded: true,
        text: typeof text === 'string' ? text : '',
        ...(parsedBlobs.blobs && parsedBlobs.blobs.length ? { blobs: parsedBlobs.blobs } : {}),
      },
    };
  }
  if (error !== undefined && typeof error !== 'string') return { ok: false, error: 'tool_result.error must be a string' };
  if (typeof error === 'string' && error.length > MAX_ERROR_CHARS) {
    return { ok: false, error: `tool_result.error exceeds ${MAX_ERROR_CHARS} characters` };
  }
  return {
    ok: true,
    result: {
      id,
      succeeded: false,
      error: typeof error === 'string' && error.length > 0 ? error : 'Remote tool failed',
    },
  };
}
