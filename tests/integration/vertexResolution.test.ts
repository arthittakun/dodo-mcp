import { generateKeyPairSync } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { VERTEX_BASE_URL } from '../../src/services/ai/vertex.js';
import type { CreativeJobData } from '../../src/services/multimodal/creativeService.js';
import { ResourceChunk, ResourceInfo, ResourcePreview } from '../../src/services/resources/contracts.js';
import { assertOk, blocks } from '../helpers/multimodal.js';
import { callToolLegacy, launch, obtainToken } from '../helpers/testServer.js';

const tiers = ['1K', '2K', '4K', '8K'] as const;
const model = 'gemini-nano-banana-3';
const alternate = 'gemini-nano-banana-2.1';
const endpoint = '/v1/projects/vertex-fixture/locations/global/publishers/google/models/';
const oauthUrl = 'https://oauth2.googleapis.com/token';
const accessToken = 'fixture-resolution-oauth-token';
const pixels = (tier: string) => Number.parseInt(tier, 10) * 1024;

it('discovers Nano Banana 3, generates and edits at every Vertex tier, and collects each render once over MCP', async () => {
  // Solid pixels keep the wire fixtures small while exercising the full 8192² decoder and preview budgets.
  const images = new Map<string, { mimeType: string; data: string }>();
  for (const tier of tiers) {
    const large = tier === '4K' || tier === '8K';
    const raster = sharp({ create: { width: pixels(tier), height: pixels(tier), channels: 3, background: '#5577aa' } });
    const bytes = await (large ? raster.jpeg() : raster.png()).toBuffer();
    images.set(tier, { mimeType: large ? 'image/jpeg' : 'image/png', data: bytes.toString('base64') });
  }
  const serviceAccount = JSON.stringify({
    type: 'service_account', project_id: 'vertex-fixture', client_email: 'fixture@vertex-fixture.iam.gserviceaccount.com',
    private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
    token_uri: oauthUrl,
  });
  const posts: Array<{ path: string; body: unknown }> = [];
  const gets: string[] = [];
  const fixture = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer ' + accessToken || req.headers['x-goog-api-key']) {
      res.statusCode = 401; res.end('{}'); return;
    }
    if (req.method === 'GET') {
      gets.push(req.url!);
      res.end(JSON.stringify({ publisherModels: ['gemini-3.5-flash', alternate, model].map(id => ({ name: 'publishers/google/models/' + id })) }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { generationConfig?: { imageConfig?: { imageSize?: string } } };
    posts.push({ path: req.url!, body });
    const inlineData = images.get(body.generationConfig?.imageConfig?.imageSize ?? '');
    if (!inlineData) { res.statusCode = 400; res.end('{}'); return; }
    const content = { role: 'model', parts: [{ inlineData }] };
    if (req.url?.endsWith(':streamGenerateContent')) {
      res.write('[' + JSON.stringify({ candidates: [{ index: 0, content }] }) + ',');
      res.end(JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP' }] }) + ']');
    } else res.end(JSON.stringify({ candidates: [{ content, finishReason: 'STOP' }] }));
  });

  const ctx = await launch({ deferWorkspace: true, toolSurface: 'full', trust: 'inspect' });
  try {
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (fixture.address() as { port: number }).port;
    const settings = ctx.server.services.installation!.ai.settings;
    const c = await settings.saveConnection({ name: 'Resolution fixture', provider: 'vertex', protocol: 'vertex', vertexAuth: 'service-account', baseUrl: VERTEX_BASE_URL }, undefined, serviceAccount);
    const saved = settings.saveMedia({ connectionId: c.id, imageModel: 'auto', imageSize: '2K' });
    const token = await obtainToken(ctx, { grantWorkspaceAccess: false });
    const call = (name: string, args: Record<string, unknown>) => callToolLegacy(ctx, token.accessToken, name, args);
    const localFetch = globalThis.fetch;
    let exchanges = 0;
    vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === oauthUrl) {
        exchanges++;
        return Promise.resolve(Response.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600 }));
      }
      if (new URL(String(url)).origin !== ctx.baseUrl) throw new Error('Unexpected outbound request');
      return localFetch(url, init);
    });
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    vi.spyOn(https, 'request').mockImplementation((...args) => {
      const [url, options, callback] = args as unknown as [URL, https.RequestOptions, (res: http.IncomingMessage) => void];
      if (url.origin !== 'https://aiplatform.googleapis.com') throw new Error('Unexpected provider host');
      return http.request(new URL(url.pathname + url.search, base), options, callback);
    });

    expect(assertOk(await call('multimodal_status', {}))).toMatchObject({ creative: { available: true, imageModel: 'auto', imageSize: '2K', modelCalls: false } });
    expect(exchanges).toBe(0);
    expect(assertOk(await call('creative_models', {}))).toMatchObject({
      protocol: 'vertex', source: 'vertex', providerPages: 1, imageSize: '2K',
      models: [{ id: alternate, mediaHint: 'image' }, { id: model, mediaHint: 'image' }],
    });

    async function collect(jobId: string) {
      for (let attempt = 0; attempt < 150; attempt++) {
        const result = await call('creative_job', { jobId });
        const job = assertOk(result) as CreativeJobData;
        if (job.status === 'queued' || job.status === 'running') {
          await new Promise(resolve => setTimeout(resolve, 80)); continue;
        }
        expect(job.status, job.error ?? job.note).toBe('completed');
        const preview = blocks(result).find(item => item.type === 'image');
        expect(preview?.mimeType).toBe('image/jpeg');
        expect(await sharp(Buffer.from(preview!.data!, 'base64')).metadata()).toMatchObject({ format: 'jpeg', width: 1024, height: 1024 });
        return job;
      }
      throw new Error('Timed out collecting Vertex fixture');
    }

    let reference = '';
    for (const tier of tiers) {
      const large = tier === '4K' || tier === '8K';
      for (const tool of ['image_generate', 'image_edit']) {
        const edit = tool === 'image_edit';
        // The 2K case inherits the saved tier. One explicit edit model bypasses discovery.
        const override = edit && tier === '4K';
        const selected = override ? alternate : model;
        const input = {
          idempotencyKey: 'vertex-' + tool + '-' + tier, prompt: edit ? 'Make the shape round' : 'A blue square',
          size: '1024x1024', ...(tier === '2K' ? {} : { imageSize: tier }),
          ...(edit ? { images: [{ resourceId: reference }] } : {}), ...(override ? { model: 'models/' + alternate } : {}),
        };
        const before = posts.length, listings = gets.length;
        const receipt = assertOk(await call(tool, input)) as CreativeJobData;
        expect(receipt).toMatchObject({ status: 'queued', kind: edit ? 'image_edit' : 'image', imageSize: tier, model: selected, replayed: false });
        const job = await collect(receipt.jobId);
        expect(job).toMatchObject({ progress: 100, error: null, imageSize: tier, model: selected });
        const resource = ResourceInfo.parse(job.resource);
        expect(resource).toMatchObject({
          mimeType: large ? 'image/jpeg' : 'image/png', source: { kind: 'generated' },
          metadata: { format: large ? 'jpeg' : 'png', width: pixels(tier), height: pixels(tier) },
        });
        // Keep edits within the smaller reference upload budget, including when requesting an 8K output.
        if (!edit && tier === '1K') reference = resource.resourceId;
        const read = { resourceId: resource.resourceId, expectedSha256: resource.sha256 };
        const bytes = ResourceChunk.parse(assertOk(await call('resource_read_range', { ...read, length: 32 })));
        expect(Buffer.from(bytes.data, 'base64').subarray(0, 3).toString('hex')).toBe(large ? 'ffd8ff' : '89504e');
        if (large) {
          const preview = await call('resource_preview', { ...read, maxEdge: 128 });
          expect(ResourcePreview.parse(assertOk(preview))).toMatchObject({ previewMimeType: 'image/jpeg', width: 128, height: 128 });
          expect(blocks(preview).some(block => block.type === 'image' && block.data?.startsWith('/9j/'))).toBe(true);
          expect(assertOk(await call('creative_job_control', { jobId: job.jobId, action: 'retry_save' }))).toMatchObject({
            status: 'completed', imageSize: tier, resource: { resourceId: resource.resourceId, sha256: resource.sha256 },
          });
        }
        expect(assertOk(await call(tool, input))).toMatchObject({ jobId: job.jobId, imageSize: tier, replayed: true });
        expect(posts).toHaveLength(before + 1);
        expect(gets).toHaveLength(listings + (override ? 0 : 1));
        expect(posts[before]).toEqual({
          path: endpoint + selected + (large ? ':streamGenerateContent' : ':generateContent'),
          body: {
            contents: [{ role: 'user', parts: [{ text: input.prompt }, ...(edit ? [{ inlineData: { mimeType: 'image/png', data: expect.stringMatching(/^iVBORw0KGgo/) } }] : [])] }],
            generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: {
              imageSize: tier, aspectRatio: '1:1', ...(large ? { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 94 } } : {}),
            } },
          },
        });
      }
    }
    const history = assertOk(await call('creative_jobs', { status: 'completed' })) as { jobs: CreativeJobData[] };
    expect(history.jobs.map(job => job.imageSize).sort()).toEqual(tiers.flatMap(tier => [tier, tier]));
    expect(settings.media()).toEqual(saved);
    expect(exchanges).toBe(1);
    expect(new Set(gets)).toEqual(new Set(['/v1beta1/publishers/google/models?pageSize=100']));
    expect(posts).toHaveLength(8);
    expect(ctx.server.workspaceSelected).toBe(false);
  } finally {
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    await ctx.cleanup();
    await new Promise<void>(resolve => { fixture.close(() => resolve()); fixture.closeAllConnections(); });
  }
}, 120000);
