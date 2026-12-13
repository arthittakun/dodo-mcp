import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { VERTEX_BASE_URL, VERTEX_EXPRESS_IMAGE_MODELS } from '../../src/services/ai/vertex.js';
import type { CreativeJobData } from '../../src/services/multimodal/creativeService.js';
import { assertOk } from '../helpers/multimodal.js';
import { callToolLegacy, launch, obtainToken } from '../helpers/testServer.js';

it('uses the documented Vertex Express catalog and publishes generated and edited PNG resources', async () => {
  const key = 'synthetic-vertex-image-key';
  const jpeg = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#233344' } }).jpeg().toBuffer();
  const ctx = await launch({ deferWorkspace: true, toolSurface: 'full', trust: 'inspect' });
  const requests: Array<{ path: string | undefined; headers: http.IncomingHttpHeaders; body: unknown }> = [];
  const fixture = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) as unknown });
    res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [
      { thought: true, inlineData: { mimeType: 'image/png', data: 'ignored' } },
      { text: 'Done.' },
      { inlineData: { mimeType: 'image/jpeg', data: jpeg.toString('base64') } },
    ] } }] }));
  });
  try {
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
    const settings = ctx.server.services.installation!.ai.settings;
    const c = await settings.saveConnection({ name: 'Vertex image fixture', provider: 'vertex', protocol: 'vertex', baseUrl: VERTEX_BASE_URL }, key);
    settings.saveMedia({ connectionId: c.id, imageModel: 'auto' });
    const token = await obtainToken(ctx, { grantWorkspaceAccess: false });
    const call = (name: string, args: Record<string, unknown>) => callToolLegacy(ctx, token.accessToken, name, args);
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    const httpsRequest = vi.spyOn(https, 'request').mockImplementation((...args) => {
      const [url, options, callback] = args as unknown as [URL, https.RequestOptions, (res: http.IncomingMessage) => void];
      return http.request(new URL(url.pathname + url.search, base), options, callback);
    });
    const listing = assertOk(await call('creative_models', {}));
    expect(listing).toMatchObject({ protocol: 'vertex', imageModel: 'auto', providerPages: 0, source: 'catalog', videoEnabled: false,
      models: [...VERTEX_EXPRESS_IMAGE_MODELS].sort().map(id => ({ id, mediaHint: 'image' })),
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);

    const generate = { prompt: 'A small matte blue glass', size: '1536x1024', idempotencyKey: 'vertex-generate-one' };
    const started = assertOk(await call('image_generate', generate)) as CreativeJobData;
    async function finish(jobId: string): Promise<CreativeJobData> {
      for (let i = 0; i < 100; i++) {
        const job = assertOk(await call('creative_job', { jobId })) as CreativeJobData;
        if (job.status !== 'queued' && job.status !== 'running') {
          expect(job.status, job.error ?? job.note).toBe('completed');
          return job;
        }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw new Error('Vertex test job did not complete');
    }
    const generated = await finish(started.jobId);
    expect(generated).toMatchObject({ model: VERTEX_EXPRESS_IMAGE_MODELS[0], resource: { mimeType: 'image/png' } });
    const source = { resourceId: generated.resource!.resourceId };
    const edited = assertOk(await call('image_edit', { images: [source], prompt: 'Make it orange', model: `models/${VERTEX_EXPRESS_IMAGE_MODELS[1]}`, idempotencyKey: 'vertex-edit-reference' })) as CreativeJobData;
    expect(await finish(edited.jobId)).toMatchObject({ model: VERTEX_EXPRESS_IMAGE_MODELS[1], resource: { mimeType: 'image/png' } });

    for (const [name, input] of [
      ['image_generate', { ...generate, background: 'transparent', idempotencyKey: 'vertex-transparent' }],
      ['image_generate', { ...generate, quality: 'high', idempotencyKey: 'vertex-quality' }],
      ['image_edit', { images: [source], mask: source, prompt: 'Masked edit', idempotencyKey: 'vertex-edit-with-mask' }],
      ['image_remove_background', { ...source, idempotencyKey: 'vertex-remove-background' }],
      ['video_generate', { prompt: 'A blue glass', idempotencyKey: 'vertex-video' }],
    ] as const) {
      const blocked = await call(name, input);
      expect(blocked.envelope.error).toMatchObject({ code: 'NOT_SUPPORTED' });
    }
    expect(assertOk(await call('image_generate', generate))).toMatchObject({ jobId: started.jobId, replayed: true });
    expect(httpsRequest).toHaveBeenCalledTimes(2);
    expect(httpsRequest.mock.calls.map(args => String(args[0]))).toEqual(VERTEX_EXPRESS_IMAGE_MODELS.slice(0, 2).map(id => `${VERTEX_BASE_URL}/publishers/google/models/${id}:generateContent`));
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers['x-goog-api-key']).toBe(key);
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['api-revision']).toBeUndefined();
    }
    expect(requests[0]?.body).toEqual({ contents: [{ role: 'user', parts: [{ text: generate.prompt }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: '1K', aspectRatio: '3:2' } } });
    expect(requests[1]?.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'Make it orange' }, { inlineData: { mimeType: 'image/png', data: expect.stringMatching(/^iVBORw0KGgo/) } }] }] });
    expect(ctx.server.workspaceSelected).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await ctx.cleanup();
    await new Promise<void>(resolve => { fixture.close(() => resolve()); fixture.closeAllConnections(); });
  }
});
