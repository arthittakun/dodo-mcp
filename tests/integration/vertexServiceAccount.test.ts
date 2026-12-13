import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Provider } from '../../src/services/ai/contracts.js';
import * as network from '../../src/services/ai/network.js';
import { VERTEX_BASE_URL } from '../../src/services/ai/vertex.js';
import { launch } from '../helpers/testServer.js';

it('binds a Vertex JSON upload to its project across restarts, region changes and key rotation', async () => {
  const fixture = {
    type: 'service_account', project_id: 'vertex-fixture', client_email: 'fixture@vertex-fixture.iam.gserviceaccount.com',
    private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
    private_key_id: 'example-id', token_uri: 'https://oauth2.googleapis.com/token',
  };
  const serviceAccountJson = JSON.stringify(fixture);
  const connection = { name: 'Vertex fixture', provider: 'vertex', protocol: 'vertex', vertexAuth: 'service-account', baseUrl: VERTEX_BASE_URL, credentialStorage: 'env' };
  const options = { deferWorkspace: true, configPort: 0 };
  let ctx = await launch(options);
  const original = globalThis.fetch;
  let exchanges = 0;
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === fixture.token_uri) return Promise.resolve(Response.json({ access_token: 'test-access-' + ++exchanges, token_type: 'Bearer', expires_in: 3600 }));
    return original(url, init);
  });
  const post = (body: unknown) => {
    const url = new URL(ctx.configUrl!);
    return original(url.origin + '/api/ai/connection', {
      method: 'POST', headers: { authorization: 'Bearer ' + url.hash.slice(1), 'content-type': 'application/json',
        'x-dodo-workspace': ctx.server.workspaceId, 'x-dodo-epoch': ctx.server.epoch },
      body: JSON.stringify(body),
    });
  };
  try {
    expect((await post({ connection })).status).toBe(401);
    expect((await post({ connection, apiKey: 'dummy', serviceAccountJson })).status).toBe(400);
    expect((await post({ connection: { ...connection, protocol: 'responses' }, serviceAccountJson })).status).toBe(400);
    expect((await post({ connection: { ...connection, vertexLocation: 'invalid/../path' }, serviceAccountJson })).status).toBe(400);
    expect((await post({ connection: { ...connection, vertexProjectId: 'unrelated-project' }, serviceAccountJson })).status).toBe(400);
    expect((await post({ connection: { ...connection, baseUrl: 'https://example.org/v1' }, serviceAccountJson })).status).toBe(403);
    const saved = await post({ connection, serviceAccountJson });
    expect(saved.status).toBe(200);
    const body = await saved.text();
    const { data: provider } = JSON.parse(body) as { data: Provider };
    expect(provider).toMatchObject({ vertexProjectId: fixture.project_id, vertexLocation: 'global' });
    expect(network.validateEndpoint(provider, []).href).toBe(VERTEX_BASE_URL + '/projects/vertex-fixture/locations/global');
    const envFile = path.join(ctx.configDir, 'credentials', 'ai', provider.id + '.env');
    expect(fs.existsSync(envFile)).toBe(true);
    const settings = ctx.server.services.installation!.ai.settings;
    const stored = await settings.credentials.get(provider.id, 'env', provider.credentialEnvVar);
    expect(() => network.providerAuthHeaders(provider, stored)).toThrow(/OAuth token/);
    expect(exchanges).toBe(0);
    const token = await settings.credential(provider);
    expect(network.providerAuthHeaders(provider, token)).toEqual({ authorization: 'Bearer test-access-1' });
    expect(await settings.credential(provider)).toBe(token);
    const state = JSON.stringify(settings.state());
    const db = JSON.stringify(settings.store.db.prepare('SELECT payload FROM ai_settings').all());
    for (const secret of [fixture.client_email, fixture.private_key_id, 'PRIVATE KEY', stored, token]) {
      expect((body + state + db).includes(secret)).toBe(false);
    }
    const { configDir, fixtureDir } = ctx;
    await ctx.cleanup();
    ctx = await launch({ ...options, configDir, fixtureDir });
    const restored = ctx.server.services.installation!.ai.settings;
    expect(restored.credentialState(provider.id).present).toBe(true);
    const edited = await restored.saveConnection({ ...provider, vertexLocation: 'us-central1' });
    expect(network.validateEndpoint(edited, []).href).toBe('https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-fixture/locations/us-central1');
    expect(network.validateEndpoint({ ...edited, vertexLocation: 'eu' }, []).hostname).toBe('aiplatform.eu.rep.googleapis.com');
    expect(await restored.credential(edited)).toBe('test-access-2');
    await expect(restored.saveConnection({ ...connection, id: provider.id, vertexAuth: undefined })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const disabled = await restored.saveConnection({ ...edited, enabled: false });
    const enabled = await restored.saveConnection({ ...disabled, enabled: true });
    const rotated = await restored.saveConnection(enabled, undefined, JSON.stringify({ ...fixture, private_key_id: 'second-id' }));
    expect(() => restored.assertCredential(rotated, 'test-access-2')).toThrow();
    expect(await restored.credential(rotated)).toBe('test-access-3');
    await restored.remove('connection', provider.id);
    expect(fs.existsSync(envFile)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await ctx.cleanup();
  }
});
