/** 只允许 http(s) 根地址；路径固定，不接受调用方传任意 URL。 */

export function validateHttpBase(value, label) {
  if (!value) return null;
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`${label} 不是合法 URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`${label} 必须是 http(s)`);
  if (!url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} 不能带账号、查询或片段`);
  }
  return url;
}

export function endpoint(base, path) {
  const url = new URL(base);
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (url.pathname.endsWith(normalized)) return url.toString();
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${normalized}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export async function readLimited(response, maxBytes) {
  const length = Number(response.headers.get('content-length') || 0);
  if (length > maxBytes) throw new Error(`响应体 ${length} B 超过上限 ${maxBytes} B`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error(`响应体 ${bytes.length} B 超过上限 ${maxBytes} B`);
  return bytes;
}
