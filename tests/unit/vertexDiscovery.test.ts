import { generateKeyPairSync } from 'node:crypto';
import dns from 'node:dns/promises';
import type http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DodoError } from '../../src/errors.js';
import { AISettings } from '../../src/services/ai/settings.js';
import { VERTEX_BASE_URL, VERTEX_IMAGE_MODELS, VERTEX_EXPRESS_IMAGE_MODELS } from '../../src/services/ai/vertex.js';
import { openDatabase } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';

const credential = JSON.stringify({
  type: 'service_account', project_id: 'vertex-fixture', client_email: 'fixture@vertex-fixture.iam.gserviceaccount.com',
  private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
  token_uri: 'https://oauth2.googleapis.com/token',
});
const accessToken = 'synthetic-vertex-discovery-token';
const connection = { name: 'Discovery fixture', protocol: 'vertex', provider: 'vertex', baseUrl: VERTEX_BASE_URL };
const publisher = (id: string) => ({ name: 'publishers/google/models/' + id });
const imageIds = (models: Array<{ id: string; mediaHint?: string }>) => models.filter(item => item.mediaHint === 'image').map(item => item.id);

describe('Vertex AI publisher model discovery', () => {
  let settings: AISettings;
  const requests: Array<{ url: string; method?: string | undefined; headers: unknown }> = [];
  const responses: Array<{ status?: number; body: unknown }> = [];
  const serviceAccount = (vertexLocation = 'global') => settings.saveConnection({ ...connection, vertexAuth: 'service-account', vertexLocation }, undefined, credential);

  beforeEach(() => {
    settings = new AISettings(new Store(openDatabase(':memory:')), []);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600 })));
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    vi.spyOn(https, 'request').mockImplementation((...args) => {
      const [url, options, callback] = args as unknown as [URL, https.RequestOptions, (res: http.IncomingMessage) => void];
      requests.push({ url: url.href, method: options.method, headers: options.headers });
      const response = responses.shift();
      if (!response) throw new Error('Unexpected publisher request');
      const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      const stream = Object.assign(Readable.from([body]), { statusCode: response.status ?? 200 });
      return { setTimeout() {}, on() {}, end() { callback(stream as http.IncomingMessage); } } as unknown as http.ClientRequest;
    });
  });
  afterEach(() => {
    requests.length = responses.length = 0;
    vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
    settings.close(); settings.store.db.close();
  });

  it('uses OAuth and the publisher-scoped API, follows encoded cursors and classifies new Gemini image IDs', async () => {
    const c = await serviceAccount();
    responses.push({ body: { publisherModels: [
      publisher('gemini-nano-banana-3'), publisher('gemini-3.5-flash'), publisher('imagen-4.0-generate-001'),
      { name: 'publishers/other/models/gemini-foreign-image' }, publisher('../gemini-image'), publisher('gemini-' + 'x'.repeat(200)),
    ], nextPageToken: 'next&key=invalid' } }, { body: { publisherModels: [
      publisher('gemini-nano-banana-3'), publisher('gemini-nano-banana-2.1'), publisher('gemini-3.1-flash-image-preview'),
      publisher('gemini-9-future-image'), publisher('gemini-image-embedding'), publisher('gemini-image-to-video'),
    ] } });
    const result = await settings.modelsPage(c.id);
    expect(result).toMatchObject({ source: 'vertex', truncated: false, pages: 2, rejectedIds: 3 });
    expect(imageIds(result.models)).toEqual(['gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image-preview', 'gemini-9-future-image']);
    expect(result.models).toContainEqual({ id: 'gemini-3.5-flash', mediaHint: 'unknown' });
    expect(JSON.stringify(result)).not.toContain(accessToken);
    expect(fetch).toHaveBeenCalledTimes(1);
    const base = 'https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=100';
    expect(requests.map(r => r.url)).toEqual([base, base + '&pageToken=next%26key%3Dinvalid']);
    for (const request of requests) {
      expect(request).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer ' + accessToken } });
      expect(request.headers).not.toHaveProperty('x-goog-api-key');
    }
  });

  it.each([
    ['us', 'aiplatform.us.rep.googleapis.com', 'gemini-3.1-flash-image'],
    ['eu', 'aiplatform.eu.rep.googleapis.com', 'gemini-3.1-flash-image'],
    ['us-central1', 'us-central1-aiplatform.googleapis.com', 'gemini-2.5-flash-image'],
  ])('uses the selected %s endpoint and omits known global-only image models', async (location, host, model) => {
    const c = await serviceAccount(location);
    responses.push({ body: { publisherModels: VERTEX_IMAGE_MODELS.map(publisher) } }, { body: { totalTokens: 4 } });
    expect(imageIds(await settings.models(c.id))).toEqual([model]);
    await settings.checkMediaConnection(c.id);
    expect(requests[0]?.url).toBe('https://' + host + '/v1beta1/publishers/google/models?pageSize=100');
    expect(requests[1]?.url).toBe('https://' + host + '/v1/projects/vertex-fixture/locations/' + location + '/publishers/google/models/' + model + ':countTokens');
  });

  it('uses the Express subset without looking up credentials or contacting a service', async () => {
    const c = await settings.saveConnection(connection);
    const result = await settings.modelsPage(c.id);
    expect(result).toMatchObject({ source: 'catalog', pages: 0 });
    expect(imageIds(result.models)).toEqual(VERTEX_EXPRESS_IMAGE_MODELS);
    expect(imageIds(result.models)).not.toContain('gemini-nano-banana-3');
    expect(fetch).not.toHaveBeenCalled(); expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('labels catalog fallback on permission denial or missing image models and never exposes provider errors', async () => {
    const c = await serviceAccount();
    responses.push({ status: 403, body: { error: 'private details' } }, { body: { publisherModels: [publisher('gemini-3.5-flash')] } });
    const fallback = await settings.modelsPage(c.id);
    expect(fallback).toMatchObject({ source: 'catalog', pages: 1, note: expect.stringContaining('HTTP 403') });
    expect(imageIds(fallback.models)).toEqual(VERTEX_IMAGE_MODELS);
    expect(JSON.stringify(fallback)).not.toContain('private details');
    expect(await settings.modelsPage(c.id)).toMatchObject({ source: 'catalog', note: expect.stringContaining('no eligible') });
  });

  it('keeps the live choices when a later publisher page is unavailable', async () => {
    const c = await serviceAccount();
    responses.push({ body: { publisherModels: [publisher('gemini-3.1-flash-image')], nextPageToken: 'second' } }, { status: 503, body: {} });
    const result = await settings.modelsPage(c.id);
    expect(result).toMatchObject({ source: 'vertex', truncated: true, pages: 2 });
    expect(imageIds(result.models)).toEqual(['gemini-3.1-flash-image']);
  });

  it('bounds repeated cursors without replacing live results with catalog entries', async () => {
    const c = await serviceAccount();
    const page = { body: { publisherModels: [publisher('gemini-next-image')], nextPageToken: 'same' } };
    responses.push(page, page);
    const result = await settings.modelsPage(c.id);
    expect(result).toMatchObject({ source: 'vertex', pages: 2, truncated: true });
    expect(imageIds(result.models)).toEqual(['gemini-next-image']);
  });

  it('stops collecting after ten Model Garden pages even if every cursor is unique', async () => {
    const c = await serviceAccount();
    for (let i = 0; i < 10; i++) responses.push({ body: { publisherModels: [publisher('gemini-next-image-' + i)], nextPageToken: 'next-' + i } });
    const result = await settings.modelsPage(c.id);
    expect(result).toMatchObject({ source: 'vertex', pages: 10, truncated: true });
    expect(imageIds(result.models)).toHaveLength(10);
  });

  it('does not hide revoked credentials, escaped token echoes or redirects behind a catalog fallback', async () => {
    const c = await serviceAccount();
    responses.push({ status: 401, body: {} }, { body: JSON.stringify({ publisherModels: [publisher(accessToken)] }).replace('synthetic', '\\u0073ynthetic') }, { status: 302, body: {} });
    await expect(settings.modelsPage(c.id)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(settings.modelsPage(c.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(settings.modelsPage(c.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(requests).toHaveLength(3);
  });

  it('checks caller authority before OAuth and each page, honors cancellation, and releases the lease', async () => {
    const c = await serviceAccount();
    await expect(settings.modelsPage(c.id, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    const controller = new AbortController();
    await expect(settings.modelsPage(c.id, { signal: controller.signal, beforeSend: () => controller.abort() })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    expect(fetch).not.toHaveBeenCalled();
    responses.push({ body: { publisherModels: [publisher('gemini-next-image')], nextPageToken: 'next' } });
    const beforeSend = () => { if (requests.length) throw new DodoError('FORBIDDEN', 'caller no longer authorized'); };
    await expect(settings.modelsPage(c.id, { beforeSend })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(requests).toHaveLength(1);
    await expect(settings.saveConnection({ ...c, name: 'Lease released' })).resolves.toMatchObject({ name: 'Lease released' });
  });

  it('enforces the discovery deadline during a pending OAuth token exchange', async () => {
    const c = await serviceAccount();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
    const result = expect(settings.modelsPage(c.id)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    await vi.advanceTimersByTimeAsync(15000);
    await result;
    expect(dns.lookup).not.toHaveBeenCalled();
    await expect(settings.remove('connection', c.id)).resolves.toBeUndefined();
  });

  it('persists valid image size patches and resets resolution after changing to a non-Vertex connection', async () => {
    const c = await serviceAccount();
    settings.saveMedia({ connectionId: c.id, imageModel: 'publishers/google/models/gemini-nano-banana-3', imageSize: '8K' });
    expect(settings.media()).toMatchObject({ imageModel: 'gemini-nano-banana-3', imageSize: '8K' });
    expect(() => settings.saveMedia({ imageModel: 'gemini-2.5-flash-image' })).toThrow(/8K/);
    expect(settings.saveMedia({ imageSize: '4K' })).toMatchObject({ imageModel: 'gemini-nano-banana-3', imageSize: '4K' });
    const other = await settings.saveConnection({ name: 'Fixture', provider: 'custom', protocol: 'responses', baseUrl: 'https://example.invalid/v1' });
    expect(settings.saveMedia({ connectionId: other.id, imageModel: 'auto' })).toMatchObject({ imageSize: '1K' });
  });
});
