// @ts-check
/**
 * Tiny HTTP mock for adapter tests: a node:http server on 127.0.0.1 whose answers come from a
 * handler. Every request is recorded with method, url, headers and parsed JSON body.
 */
import { createServer } from 'node:http';

/**
 * @typedef {{ method: string, url: string, headers: import('node:http').IncomingHttpHeaders, body: any }} RecordedRequest
 * @typedef {{ status?: number, headers?: Record<string, string>, json?: unknown, text?: string,
 *             sse?: (string | object | { event: string, data: unknown })[], ndjson?: object[], delayMs?: number }} MockAnswer
 */

/** @param {unknown} v */
const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

/** One SSE frame. @param {string | object} item */
function sseFrame(item) {
  const it = /** @type {any} */ (item);
  if (it && typeof it === 'object' && typeof it.event === 'string' && 'data' in it) {
    return `event: ${it.event}\ndata: ${asText(it.data)}\n\n`;
  }
  return `data: ${asText(item)}\n\n`;
}

/** @param {MockAnswer} a @returns {{ type: string, payload: string }} */
function encode(a) {
  if (a.sse) return { type: 'text/event-stream', payload: a.sse.map(sseFrame).join('') };
  if (a.ndjson) return { type: 'application/x-ndjson', payload: a.ndjson.map((o) => JSON.stringify(o)).join('\n') + '\n' };
  if (a.json !== undefined) return { type: 'application/json', payload: JSON.stringify(a.json) };
  return { type: 'text/plain', payload: a.text ?? '' };
}

/** @param {string} raw */
function parseBody(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

/**
 * @param {(req: RecordedRequest, body: any) => MockAnswer | Promise<MockAnswer>} handler
 * @returns {Promise<{ url: string, requests: RecordedRequest[], close: () => Promise<void> }>}
 */
export async function startMockServer(handler) {
  /** @type {RecordedRequest[]} */
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const rec = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body: parseBody(raw) };
      requests.push(rec);
      try {
        const answer = (await handler(rec, rec.body)) ?? {};
        if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
        if (res.destroyed) return;
        const { type, payload } = encode(answer);
        res.writeHead(answer.status ?? 200, { 'content-type': type, ...answer.headers });
        res.end(payload);
      } catch (err) {
        if (!res.destroyed) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end(String(err)); }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
