import { addressClass } from '../../security/outboundAddress.js';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import { DodoError } from '../../errors.js';
import type { Provider } from './contracts.js';
import { VERTEX_BASE_URL, vertexProjectEndpoint } from './vertex.js';
import { isVertexCredential } from './vertexServiceAccount.js';
const canceledRequest = () => new DodoError('CONFLICT', 'provider connection failed or canceled; outcome uncertain, not retried');
/** Bound waits that do not natively support AbortSignal, without abandoning their rejection handler. */
export function waitForProvider<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(canceledRequest());
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
export function validateEndpoint(connection: Provider, adminPorts: number[]): URL {
  const u = new URL(connection.baseUrl);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new DodoError('INVALID_INPUT', 'provider URL must be an HTTP(S) base URL without credentials, query or fragment');
  if (connection.protocol === 'vertex' && (u.href.replace(/\/$/, '') !== VERTEX_BASE_URL || connection.allowPrivateNetwork)) {
    throw new DodoError('FORBIDDEN', 'Vertex AI requires the official Google Cloud API base and a public connection');
  }
  if (/(?:^|\/)(?:models(?:\/[^/]+)?|responses|messages|interactions(?:\/[^/]+)?|chat\/completions|chat|tags|show|images(?:\/(?:generations|edits))?|videos(?:\/[^/]+(?:\/content)?)?)\/?$/.test(u.pathname)) throw new DodoError('INVALID_INPUT', 'provider URL must stop at the API base (for example /v1 or /v1beta); remove endpoint paths such as /models, /images/generations, /interactions or /chat/completions');
  if (u.protocol === 'http:' && !connection.allowPrivateNetwork) throw new DodoError('FORBIDDEN', 'HTTP requires explicit private endpoint permission');
  if (adminPorts.includes(Number(u.port || (u.protocol === 'https:' ? 443 : 80)))) throw new DodoError('FORBIDDEN', 'DODO control and MCP ports cannot be AI endpoints');
  if (connection.vertexAuth === 'service-account') {
    if (connection.protocol !== 'vertex') throw new DodoError('INVALID_INPUT', 'Service Account authentication requires Vertex AI');
    return vertexProjectEndpoint(connection);
  }
  if (connection.vertexProjectId !== undefined || connection.vertexLocation !== undefined) throw new DodoError('INVALID_INPUT', 'project and location require Vertex AI Service Account authentication');
  return u;
}

export function providerAuthHeaders(connection: Provider, key: string): Record<string, string> {
  if (!key) return {};
  if (isVertexCredential(key)) throw new DodoError('AUTH_REQUIRED', 'Vertex AI requires a short-lived OAuth token');
  if (connection.protocol === 'anthropic') return { 'x-api-key': key };
  if (connection.protocol === 'gemini' || (connection.protocol === 'vertex' && !connection.vertexAuth)) return { 'x-goog-api-key': key };
  return { authorization: `Bearer ${key}` };
}
/** Resolve once, validate every address, then pin the selected address on the actual socket. */
export async function providerRequest(connection: Provider, suffix: string, key: string, body: unknown | undefined,
  adminPorts: number[], signal?: AbortSignal, onChunk?: (line: string) => void, beforeSend?: () => void): Promise<{ status: number; text: string }> {
  if (signal?.aborted) throw canceledRequest();
  const base = validateEndpoint(connection, adminPorts);
  // Model Garden lists at publisher scope on the same validated Google host.
  // Inference and token counts retain the v1 project/location prefix.
  if (connection.vertexAuth === 'service-account' && body === undefined && suffix.startsWith('publishers/google/models?')) {
    base.pathname = '/v1beta1';
  }
  const host = base.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await waitForProvider(dns.lookup(host, { all: true }), signal);
  if (signal?.aborted) throw canceledRequest();
  if (!addresses.length) throw new DodoError('NOT_SUPPORTED', 'provider hostname has no address');
  for (const { address } of addresses) {
    const kind = addressClass(address);
    if (kind === 'denied' || (kind === 'private' && !connection.allowPrivateNetwork) || (kind === 'public' && base.protocol === 'http:')) throw new DodoError('FORBIDDEN', 'provider address is not allowed by endpoint policy');
  }
  // Node's HTTP agent requests lookup({ all:true }) so it can implement its
  // own connection ordering. Return the already-reviewed pinned address in
  // that shape; returning the legacy (address, family) tuple there makes
  // public DNS providers fail with ERR_INVALID_IP_ADDRESS on current Node.
  const chosen = addresses.find(entry => entry.family === 4) ?? addresses[0]!;
  const url = new URL(base.toString().replace(/\/$/, '') + '/' + suffix.replace(/^\//, ''));
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: connection.protocol === 'vertex' ? 'application/json' : 'application/json, text/event-stream', ...providerAuthHeaders(connection, key) };
  if (connection.protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  if (signal?.aborted) throw canceledRequest();
  beforeSend?.();
  if (signal?.aborted) throw canceledRequest();
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: payload === undefined ? 'GET' : 'POST', headers, agent: false, ...(signal ? { signal } : {}),
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options.all) callback(null, [chosen]);
        else callback(null, chosen.address, chosen.family);
      },
    }, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) { response.resume(); reject(new DodoError('FORBIDDEN', 'provider redirects are refused; credentials were not forwarded')); return; }
      let bytes = 0; let text = ''; let pending = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk); if (bytes > 4 * 1024 * 1024) { req.destroy(); reject(new DodoError('RESOURCE_LIMIT', 'provider response is too large')); return; }
        text += chunk; pending += chunk;
        for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) { const line = pending.slice(0, i).trim(); pending = pending.slice(i + 1); if (onChunk && status < 400) onChunk(line); }
      });
      response.on('error', () => reject(new DodoError('CONFLICT', 'provider response failed; not retried')));
      response.on('aborted', () => reject(new DodoError('CONFLICT', 'provider response interrupted; outcome uncertain, not retried')));
      response.on('end', () => resolve({ status, text }));
    });
    req.setTimeout(120000, () => req.destroy());
    req.on('error', () => reject(new DodoError('CONFLICT', 'provider connection failed or canceled; outcome uncertain, not retried')));
    req.end(payload);
  });
}
