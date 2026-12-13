import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { PRESETS } from '../../src/services/ai/contracts.js';
import { CREATIVE_MEDIA_DEFAULTS, CREATIVE_IMAGE_PRESETS, CreativeSettingsInput } from '../../src/services/multimodal/creativeSettings.js';

const executablePath = process.env['DODO_TEST_CHROMIUM_EXECUTABLE'] ?? chromium.executablePath();
interface Connection { id: string; name: string; provider: string; protocol: string; baseUrl: string; enabled: boolean; credentialPresent: boolean; credentialStorage: string; credentialEnvVar?: string; allowPrivateNetwork: boolean; vertexAuth?: 'service-account'; vertexProjectId?: string; vertexLocation?: string }
interface FixtureOptions {
  connections?: Connection[];
  media?: Record<string, unknown>;
  projects?: Array<{ projectId: string; displayName: string; available: boolean }>;
  credentialStorageOptions?: Array<{ id: string; available: boolean }>;
  existingEnvVars?: string[];
  models?: (connectionId: string) => Promise<{ data?: Array<{ id: string; mediaHint?: 'image' | 'unknown' }>; source?: 'catalog' | 'vertex'; status?: number; error?: string }>;
  failMediaSave?: boolean;
  jobs?: Array<{ jobId: string; kind: string; model: string; status: string; progress: number; createdAt: number; note: string; error?: string; diagnostics?: Record<string, unknown> }>;
}

async function fixture(options: FixtureOptions = {}) {
  const browser = await chromium.launch({ headless: true, executablePath }), page = await browser.newPage();
  const state = { presets: PRESETS, connections: options.connections ?? [] as Connection[], credentialStorageOptions: options.credentialStorageOptions, profiles: [], permissions: [], projects: options.projects ?? [{ projectId: 'prj_fixture0001', displayName: 'Media fixture', available: true }], runs: [], accessMode: 'personal', media: { ...CreativeSettingsInput.parse(options.media ?? {}), revision: 0 }, mediaDefaults: CREATIVE_MEDIA_DEFAULTS, mediaPresets: CREATIVE_IMAGE_PRESETS };
  const requests: Array<{ path: string; body?: Record<string, unknown> }> = [], errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://owner-fixture.invalid/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/') { await route.fulfill({ contentType: 'text/html', body: '<button data-wb-view="providers">Providers</button><main id="workbench"><div id="wb-toolbar"></div><select id="wb-project"></select><button id="wb-select"></button><button id="wb-refresh"></button><div id="wb-root"></div><div id="wb-summary"></div><div id="wb-notice"></div><div id="wb-body"></div></main>' }); return; }
    const body = request.method() === 'POST' ? request.postDataJSON() as Record<string, unknown> : undefined;
    requests.push({ path: url.pathname, ...(body ? { body } : {}) });
    let data: unknown;
    if (url.pathname === '/api/ai/state') data = state;
    else if (url.pathname === '/api/ai/connection') {
      const c = body!['connection'] as Omit<Connection, 'id' | 'credentialPresent'> & { id?: string };
      const previous = state.connections.find(value => value.id === c.id);
      const connection: Connection = { ...c, id: c.id ?? `ai_fixture000${state.connections.length + 1}`, credentialPresent: Boolean(body!['apiKey']) || previous?.credentialPresent === true || options.existingEnvVars?.includes(c.credentialEnvVar ?? '') === true };
      if(c.vertexAuth === 'service-account'){
        const json = body!['serviceAccountJson'];
        if (typeof json === 'string') {
          connection.vertexProjectId = (JSON.parse(json) as {project_id: string}).project_id;
          connection.credentialPresent = true;
        } else if (previous?.vertexProjectId) connection.vertexProjectId = previous.vertexProjectId;
      }
      if (connection.credentialStorage === 'env' && !connection.credentialEnvVar) connection.credentialEnvVar = `DODO_AI_KEY_${connection.id.toUpperCase()}`;
      if (previous) state.connections.splice(state.connections.indexOf(previous), 1, connection); else state.connections.push(connection);
      data = connection;
    } else if (url.pathname === '/api/ai/media') {
      if (options.failMediaSave || body!['expectedRevision'] !== state.media.revision) { await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Creative Media changed in another session; refresh' }) }); return; }
      const { expectedRevision: _expectedRevision, revision: _revision, ...patch } = body!;
      const { revision: _savedRevision, ...previousMedia } = state.media; state.media = { ...CreativeSettingsInput.parse({ ...previousMedia, ...patch }), revision: state.media.revision + 1 }; data = state.media;
    }
    else if (url.pathname === '/api/ai/media/status') data = { available: !!state.media.connectionId, blockers: state.media.connectionId ? [] : ['connection_missing'] };
    else if (url.pathname === '/api/ai/media/check') {
      const vertex = state.connections.some(connection => connection.id === body!['connectionId'] && connection.protocol === 'vertex');
      data = { checkedAt: Date.now(), latencyMs: 7, modelCount: 2, truncated: false, inferenceTested: false, billingVerified: false, ...(vertex ? { source: 'catalog' } : {}) };
    }
    else if (url.pathname === '/api/ai/media/jobs') data = { jobs: options.jobs ?? [], nextCursor: null };
    else if (/^\/api\/ai\/media\/jobs\/[^/]+\/control$/.test(url.pathname)) data = { jobId: url.pathname.split('/').at(-2), status: body!['action'] === 'retry_save' ? 'completed' : 'stopped' };
    else if (url.pathname === '/api/ai/models' || url.pathname === '/api/ai/models/page') {
      const response = options.models ? await options.models(String(body!['connectionId'])) : { data: [{ id: 'fixture-image-a' }, { id: 'fixture-image-b' }] };
      if (response.error) { await route.fulfill({ status: response.status ?? 400, contentType: 'application/json', body: JSON.stringify({ ok: false, error: response.error }) }); return; }
      data = url.pathname.endsWith('/page') ? { models: response.data ?? [], truncated: false, pages: response.source === 'catalog' ? 0 : 1, rejectedIds: 0, source: response.source } : response.data ?? [];
    }
    else throw new Error(`unexpected route ${url.pathname}`);
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, data }) });
  });
  await page.goto('https://owner-fixture.invalid/');
  await page.addScriptTag({ content: 'window.DodoRecovery = window.DodoDataRecovery = window.DodoDeployment = () => async () => {};' });
  await page.addScriptTag({ content: fs.readFileSync(path.resolve('src/server/configUi/workbench.js'), 'utf8') });
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  const panel = page.locator('#wb-creative-media');
  await panel.waitFor({ timeout: 3000 });
  return { browser, page, panel, state, requests, errors };
}

describe.skipIf(!fs.existsSync(executablePath))('creative media owner UI', () => {
  it('saves a disabled provider draft while retaining the selected media connection', async () => {
    const selected: Connection = { id: 'ai_fixture0001', name: 'Current images', provider: 'custom', protocol: 'responses', baseUrl: 'https://current-images.example/v1', enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false };
    const { browser, page, panel, state, requests, errors } = await fixture({ connections: [selected], projects: [], media: { connectionId: selected.id, imageModel: 'selected-image-model' } });
    try {
      await panel.locator('summary').click();
      await panel.locator('input[name=mediaProviderName]').fill('Disabled image draft');
      await panel.locator('input[name=mediaApiKey]').fill('synthetic-disabled-draft-key');
      await panel.locator('input[name=mediaProviderEnabled]').uncheck();
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections.length).toBe(2);
      expect(state.connections[1]).toMatchObject({ name: 'Disabled image draft', enabled: false, credentialPresent: true });
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('ที่ปิดใช้งานไว้แล้ว');
      expect(state.media).toMatchObject({ connectionId: selected.id, imageModel: 'selected-image-model' });
      expect(requests.filter(request => request.path === '/api/ai/media')).toHaveLength(0);
      expect(await panel.locator('select[name=mediaConnection]').inputValue()).toBe(selected.id);
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('makes a saved provider ready for global chat tools with no registered or selected project', async () => {
    const { browser, page, panel, state, requests, errors } = await fixture({ projects: [] });
    try {
      expect(await page.locator('#wb-toolbar').isVisible()).toBe(false);
      expect(await panel.textContent()).toContain('ไม่ต้องสร้างหรือเลือกโปรเจกต์');
      expect(await panel.locator('input[name=mediaEnabled], input[name=mediaAllowImageUpload], input[name^="mediaProject-"]').count()).toBe(0);
      await panel.locator('summary').click();
      await panel.locator('input[name=mediaApiKey]').fill('synthetic-global-image-key');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0001');
      expect(state.media).toMatchObject({ enabled: true, allowImageUpload: true, projectIds: [], imageModel: 'auto' });
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      await panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true }).click();
      await expect.poll(() => requests.filter(request => request.path === '/api/ai/media').length).toBe(2);
      expect(state.media).toMatchObject({ enabled: true, allowImageUpload: true, projectIds: [] });
      expect(requests.some(request => request.path === '/api/ai/project')).toBe(false);
      expect(state.projects).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('offers permanent server Env storage for images, retains references and supports an existing variable without a browser key', async () => {
    const storageOptions = [{ id: 'session', available: true }, { id: 'env', available: true }, { id: 'keychain', available: false }];
    const { browser, page, panel, state, requests, errors } = await fixture({ credentialStorageOptions: storageOptions, existingEnvVars: ['DODO_EXTERNAL_IMAGE_KEY'] });
    const key = 'synthetic-persistent-env-ui-key';
    const saves = () => requests.filter(request => request.path === '/api/ai/connection');
    try {
      await panel.locator('summary').click();
      expect(await panel.locator('select[name=mediaCredentialStorage]').inputValue()).toBe('env');
      expect(await panel.locator('input[name=mediaCredentialEnvVar]').isVisible()).toBe(true);
      expect(await panel.locator('option[value=keychain]').getAttribute('disabled')).toBe('');
      expect(await panel.textContent()).toContain('เครื่องที่รัน DODO');
      await panel.locator('input[name=mediaApiKey]').fill(key);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0001');
      expect(state.connections[0]).toMatchObject({ credentialStorage: 'env', credentialEnvVar: 'DODO_AI_KEY_AI_FIXTURE0001', credentialPresent: true });
      expect(saves()[0]?.body?.['connection']).toMatchObject({ credentialStorage: 'env' });
      expect(saves()[0]?.body?.['connection']).not.toHaveProperty('credentialEnvVar');
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก', exact: true }).click();
      expect(await panel.locator('input[name=mediaCredentialEnvVar]').inputValue()).toBe('DODO_AI_KEY_AI_FIXTURE0001');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      await panel.locator('input[name=mediaProviderName]').fill('Persistent image renamed');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections[0]?.name).toBe('Persistent image renamed');
      expect(saves()[1]?.body).not.toHaveProperty('apiKey');
      expect(saves()[1]?.body?.['connection']).toMatchObject({ credentialStorage: 'env', credentialEnvVar: 'DODO_AI_KEY_AI_FIXTURE0001' });
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก', exact: true }).click();
      await panel.locator('input[name=mediaCredentialEnvVar]').fill('DODO_CHANGED_IMAGE_KEY');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('กรอก API key ใหม่');
      expect(saves()).toHaveLength(2);
      await panel.getByRole('button', { name: 'สร้าง connection ใหม่', exact: true }).click();
      await panel.locator('input[name=mediaCredentialEnvVar]').fill('DODO_EXTERNAL_IMAGE_KEY');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0002');
      expect(saves()[2]?.body).not.toHaveProperty('apiKey');
      expect(state.connections[1]).toMatchObject({ credentialStorage: 'env', credentialEnvVar: 'DODO_EXTERNAL_IMAGE_KEY', credentialPresent: true });
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      expect(await page.evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage}})')).not.toContain(key);
      expect(JSON.stringify(state)).not.toContain(key);
      storageOptions[2]!.available = true;
      await page.getByRole('button', { name: 'Providers', exact: true }).click();
      expect(await panel.locator('option[value=keychain]').getAttribute('disabled')).toBe(null);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('saves and edits general providers with Env references and guards storage/reference changes before submission', async () => {
    const { browser, page, panel, state, requests, errors } = await fixture({ credentialStorageOptions: [{ id: 'session', available: true }, { id: 'env', available: true }, { id: 'keychain', available: false }] });
    const general = page.locator('#wb-body > section').filter({ has: page.getByRole('heading', { name: 'AI Providers', exact: true }) });
    const saves = () => requests.filter(request => request.path === '/api/ai/connection');
    const key = 'synthetic-general-env-ui-key', replacement = 'synthetic-general-env-ui-rotation';
    try {
      expect(await general.locator('select[name=storage]').inputValue()).toBe('env');
      expect(await general.locator('option[value=keychain]').getAttribute('disabled')).toBe('');
      await general.locator('select[name=provider]').selectOption('custom');
      await general.locator('input[name=name]').fill('General Env provider');
      await general.locator('input[name=baseUrl]').fill('https://general-env.example/v1');
      await general.locator('input[name=credentialEnvVar]').fill('DODO_GENERAL_IMAGE_KEY');
      await general.locator('input[name=apiKey]').fill(key);
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => state.connections.length).toBe(1);
      expect(state.connections[0]).toMatchObject({ credentialStorage: 'env', credentialEnvVar: 'DODO_GENERAL_IMAGE_KEY' });
      expect(saves()[0]?.body?.['apiKey']).toBe(key);
      await general.getByRole('button', { name: 'แก้ไข', exact: true }).click();
      expect(await general.locator('input[name=credentialEnvVar]').inputValue()).toBe('DODO_GENERAL_IMAGE_KEY');
      expect(await general.locator('input[name=apiKey]').inputValue()).toBe('');
      await general.locator('input[name=name]').fill('General Env renamed');
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => state.connections[0]?.name).toBe('General Env renamed');
      expect(saves()[1]?.body).not.toHaveProperty('apiKey');
      await general.getByRole('button', { name: 'แก้ไข', exact: true }).click();
      await general.locator('input[name=credentialEnvVar]').fill('DODO_GENERAL_ROTATED_KEY');
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('กรอก API key ใหม่');
      expect(saves()).toHaveLength(2);
      await general.locator('input[name=apiKey]').fill(replacement);
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => state.connections[0]?.credentialEnvVar).toBe('DODO_GENERAL_ROTATED_KEY');
      await general.getByRole('button', { name: 'แก้ไข', exact: true }).click();
      await general.locator('select[name=storage]').selectOption('session');
      expect(await general.locator('input[name=credentialEnvVar]').isVisible()).toBe(false);
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('กรอก API key ใหม่');
      expect(saves()).toHaveLength(3);
      await general.locator('input[name=apiKey]').fill(replacement);
      await general.getByRole('button', { name: 'บันทึก connection', exact: true }).click();
      await expect.poll(() => state.connections[0]?.credentialStorage).toBe('session');
      expect(saves()[3]?.body?.['connection']).not.toHaveProperty('credentialEnvVar');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      const browserState = await page.evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage}})');
      for (const secret of [key, replacement]) { expect(browserState).not.toContain(secret); expect(JSON.stringify(state)).not.toContain(secret); }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('offers editable official presets and saves Gemini without enabling compatibility video', async () => {
    const { browser, page, panel, state, requests, errors } = await fixture();
    const key = 'synthetic-gemini-ui-credential';
    try {
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe('https://api.openai.com/v1');
      expect(await panel.locator('input[name=mediaBaseUrl]').isEditable()).toBe(true);
      expect(await panel.locator('input[name=mediaImageModel]').inputValue()).toBe('auto');
      expect(await panel.locator('input[name=mediaVideoEnabled]').isChecked()).toBe(false);
      expect(await panel.locator('input[name=mediaVideoModel]').inputValue()).toBe('');
      expect(await panel.locator('select[name=mediaModelPicker] option[value=auto]').textContent()).toContain('Auto');
      await panel.locator('summary').click();
      await panel.locator('select[name=mediaProviderPreset]').selectOption('gemini');
      expect(await panel.locator('select[name=mediaProtocol]').inputValue()).toBe('gemini');
      expect(await panel.locator('select[name=mediaProviderImageSize]').isVisible()).toBe(false);
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe('https://generativelanguage.googleapis.com/v1beta');
      expect(await panel.locator('input[name=mediaProviderModel]').inputValue()).toBe('auto');
      await panel.locator('input[name=mediaApiKey]').fill(key);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0001');
      expect(state.connections[0]).toMatchObject({ provider: 'gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' });
      expect(state.media.imageModel).toBe('auto');
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      expect(await panel.locator('input[name=mediaVideoEnabled]').isDisabled()).toBe(true);
      expect(await panel.locator('select[name=mediaImageSize]').isVisible()).toBe(false);
      await panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true }).click();
      await expect.poll(() => state.media.revision).toBe(2);
      expect(state.media).toMatchObject({ enabled: true, projectIds: [], allowImageUpload: true, videoEnabled: false });
      for (const save of requests.filter(request => request.path === '/api/ai/media')) expect(save.body).not.toHaveProperty('imageSize');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      expect(await page.evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage}})')).not.toContain(key);
      expect(JSON.stringify(state)).not.toContain(key);
      expect(requests.find(request => request.path === '/api/ai/connection')?.body?.['apiKey']).toBe(key);
      // Provider labels are metadata; the explicitly selected wire protocol controls eligibility.
      await panel.locator('summary').click();
      await panel.locator('select[name=mediaProtocol]').selectOption('gemini');
      await panel.locator('input[name=mediaBaseUrl]').fill('https://native-images.example/v1beta');
      await panel.locator('input[name=mediaProviderModel]').fill('gemini-fixture');
      await panel.locator('input[name=mediaApiKey]').fill(key);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0002');
      expect(state.connections[1]).toMatchObject({ provider: 'openai', protocol: 'gemini' });
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0002');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('configures Vertex Express and distinguishes the model catalog from its API key test', async () => {
    const baseUrl = 'https://aiplatform.googleapis.com/v1';
    const imageModel = 'gemini-3.1-flash-image';
    const textModel = 'gemini-2.5-pro';
    const key = 'synthetic-vertex-ui-credential';
    const { browser, page, panel, state, requests, errors } = await fixture({
      models: async () => ({ source: 'catalog', data: [{ id: imageModel, mediaHint: 'image' }, { id: textModel, mediaHint: 'unknown' }] }),
    });
    const general = page.locator('#wb-body > section').filter({ has: page.getByRole('heading', { name: 'AI Providers', exact: true }) });
    try {
      await general.locator('select[name=provider]').selectOption('vertex');
      expect(await general.locator('select[name=protocol]').inputValue()).toBe('vertex');
      expect(await general.locator('input[name=baseUrl]').inputValue()).toBe(baseUrl);
      expect(await general.locator('input[name=baseUrl]').isEditable()).toBe(false);
      expect(await general.locator('input[name=private]').isDisabled()).toBe(true);

      await panel.locator('summary').click();
      await panel.locator('input[name=mediaPrivateNetwork]').check();
      await panel.locator('select[name=mediaProviderPreset]').selectOption('vertex');
      expect(await panel.locator('select[name=mediaProtocol]').inputValue()).toBe('vertex');
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe(baseUrl);
      expect(await panel.locator('input[name=mediaBaseUrl]').isEditable()).toBe(false);
      expect(await panel.locator('input[name=mediaPrivateNetwork]').isDisabled()).toBe(true);
      expect(await panel.locator('input[name=mediaPrivateNetwork]').isChecked()).toBe(false);
      expect(await panel.locator('input[name=mediaProviderModel]').inputValue()).toBe('auto');
      const providerSize = panel.locator('select[name=mediaProviderImageSize]');
      expect(await providerSize.inputValue()).toBe('1K');
      expect(await providerSize.locator('option[value="8K"]').getAttribute('disabled')).toBe('');
      await providerSize.selectOption('4K');
      await panel.locator('input[name=mediaApiKey]').fill(key);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();

      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      expect(state.connections[0]).toMatchObject({ provider: 'vertex', protocol: 'vertex', baseUrl, allowPrivateNetwork: false });
      expect(state.media).toMatchObject({ imageModel: 'auto', imageSize: '4K', videoEnabled: false });
      expect(await panel.locator('select[name=mediaImageSize]').inputValue()).toBe('4K');
      expect(await panel.locator('select[name=mediaImageSize] option[value="8K"]').getAttribute('disabled')).toBe('');
      expect(await panel.locator('input[name=mediaVideoEnabled]').isDisabled()).toBe(true);
      await expect.poll(() => panel.locator(`select[name=mediaModelPicker] option[value="${imageModel}"]`).count()).toBe(1);
      expect(await panel.locator(`select[name=mediaModelPicker] option[value="${textModel}"]`).count()).toBe(0);
      expect(await panel.textContent()).toContain('รายการแนะนำ Vertex AI');
      expect(await panel.textContent()).toContain('รายการสำรอง');
      expect(requests.some(request => request.path === '/api/ai/media/check')).toBe(false);

      const vertexCard = page.locator('#wb-body > section').filter({ has: page.getByRole('heading', { name: 'Google Cloud Vertex AI', exact: true }) });
      await vertexCard.getByRole('button', { name: 'โหลดรายชื่อโมเดล', exact: true }).click();
      await expect.poll(() => vertexCard.textContent()).toContain('รายการแนะนำ Vertex AI');
      expect(await vertexCard.textContent()).toContain(textModel);
      expect(await vertexCard.textContent()).not.toContain('credential ใช้ได้');
      await panel.getByRole('button', { name: 'ทดสอบการเชื่อมต่อ (ไม่สร้างภาพ)', exact: true }).click();
      await expect.poll(() => panel.textContent()).toContain('ยืนยันคีย์ผ่าน Vertex AI countTokens');
      expect(requests.filter(request => request.path === '/api/ai/media/check')).toHaveLength(1);
      expect(JSON.stringify(state)).not.toContain(key);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('filters live Vertex image models by mediaHint, labels fallback and keeps 8K on a global service account', async () => {
    const vertex: Connection = { id: 'ai_fixture0001', name: 'Global images', provider: 'vertex', protocol: 'vertex', baseUrl: 'https://aiplatform.googleapis.com/v1', enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false, vertexAuth: 'service-account', vertexProjectId: 'fixture-vertex', vertexLocation: 'global' };
    const other: Connection = { id: 'ai_fixture0002', name: 'Other images', provider: 'custom', protocol: 'responses', baseUrl: 'https://images.example/v1', enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false };
    const nano = 'gemini-nano-banana-3', future = 'gemini-future-image', fixed = 'gemini-2.5-flash-image', text = 'gemini-3.5-flash';
    let fallback = false;
    const { browser, page, panel, state, requests, errors } = await fixture({
      connections: [vertex, other], media: { connectionId: vertex.id, videoModel: 'existing-video' },
      models: async id => {
        if (id !== vertex.id) return { data: [{ id: 'custom-model' }] };
        if (fallback) return { source: 'catalog', data: [{ id: nano, mediaHint: 'image' }] };
        return { source: 'vertex', data: [{ id: nano, mediaHint: 'image' }, { id: future, mediaHint: 'image' }, { id: fixed, mediaHint: 'image' }, { id: text, mediaHint: 'unknown' }] };
      },
    });
    const picker = panel.locator('select[name=mediaModelPicker]'), size = panel.locator('select[name=mediaImageSize]');
    const saveMedia = panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true });
    const reload = panel.getByRole('button', { name: 'โหลดโมเดลสำหรับภาพ', exact: true });
    try {
      await expect.poll(() => panel.textContent()).toContain('3 โมเดลภาพ จาก Vertex AI Model Garden');
      expect(await picker.locator('option').allTextContents()).toEqual([expect.stringContaining('Auto'), nano, future, fixed]);
      expect(await size.locator('option').allTextContents()).toEqual(['1K', '2K', '4K', '8K']);
      expect(await size.inputValue()).toBe('1K');
      const sizeHint = panel.locator('#mediaImageSizeHint');
      expect(await sizeHint.textContent()).toContain('Nano Banana 3 รองรับ PNG พื้นหลังโปร่งใสที่ 1K และ 2K');
      const providerCard = page.locator('#wb-body > section > section').filter({ has: page.getByRole('heading', { name: vertex.name, exact: true }) });
      await providerCard.getByRole('button', { name: 'โหลดรายชื่อโมเดล', exact: true }).click();
      await expect.poll(() => providerCard.textContent()).toContain('4 โมเดล จาก Vertex AI Model Garden');
      expect(await providerCard.textContent()).toContain(text);
      expect(await providerCard.textContent()).not.toContain('credential ใช้ได้');

      await picker.selectOption(future);
      expect(await size.locator('option[value="8K"]').getAttribute('disabled')).toBe('');
      await size.selectOption('2K');
      await picker.selectOption(fixed);
      expect(await size.locator('option[value="2K"]').getAttribute('disabled')).toBe('');
      await saveMedia.click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('เฉพาะ 1K');
      expect(state.media.revision).toBe(0);
      for (const variant of ['models/GEMINI-2.5-FLASH-IMAGE-preview', 'gemini-2.5-flash-image-001', 'gemini-3.1-flash-lite-image-preview', 'publishers/google/models/Gemini-3.1-Flash-Lite-Image-001']) {
        await panel.locator('input[name=mediaImageModel]').fill(variant);
        expect(await size.locator('option:not([disabled])').allTextContents()).toEqual(['1K']);
        expect(await size.getAttribute('aria-invalid')).toBe('true');
      }
      await picker.selectOption(nano);
      expect(await size.inputValue()).toBe('2K');
      expect(await sizeHint.textContent()).toContain('แก้จากภาพอ้างอิงโดยไม่ใช้ mask');
      for (const resolution of ['4K', '8K']) {
        await size.selectOption(resolution);
        expect(await sizeHint.textContent()).toContain('JPEG พื้นหลังทึบ');
        expect(await sizeHint.textContent()).not.toContain('โปร่งใส');
      }
      fallback = true;
      await reload.click();
      await expect.poll(() => panel.textContent()).toContain('รายการสำรอง');
      expect(await picker.inputValue()).toBe(nano);
      expect(await picker.locator(`option[value="${future}"]`).count()).toBe(0);
      fallback = false;
      await reload.click();
      await expect.poll(() => panel.textContent()).toContain('3 โมเดลภาพ จาก Vertex AI Model Garden');
      expect(await panel.textContent()).not.toContain('รายการสำรอง');
      await picker.selectOption('auto');
      await saveMedia.click();
      await expect.poll(() => state.media.revision).toBe(1);
      expect(state.media).toMatchObject({ imageSize: '8K', imageModel: 'auto', videoModel: 'existing-video' });
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก' }).click();
      const providerSize = panel.locator('select[name=mediaProviderImageSize]');
      expect(await providerSize.inputValue()).toBe('8K');
      expect(await panel.textContent()).toContain('ขอ PNG พื้นหลังโปร่งใสได้ที่ 1K และ 2K ส่วน 4K และ 8K เป็น JPEG พื้นหลังทึบ');
      const location = panel.locator('input[name=mediaVertexLocation]');
      const saveProvider = panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true });
      await location.fill('europe-west4');
      await saveProvider.click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('เฉพาะ 1K');
      expect(requests.filter(request => request.path === '/api/ai/connection')).toHaveLength(0);
      await location.fill('global');
      await saveProvider.click();
      await expect.poll(() => state.media.revision).toBe(2);
      expect(state.media).toMatchObject({ imageSize: '8K', imageModel: 'auto', videoModel: 'existing-video' });
      expect(requests.find(request => request.path === '/api/ai/connection')?.body).not.toHaveProperty('serviceAccountJson');
      await panel.locator('select[name=mediaConnection]').selectOption(other.id);
      expect(await size.isVisible()).toBe(false);
      await saveMedia.click();
      await expect.poll(() => state.media.connectionId).toBe(other.id);
      expect(requests.filter(request => request.path === '/api/ai/media').at(-1)?.body).not.toHaveProperty('imageSize');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('imports a Vertex service account only at save time and edits its region without resending secrets', async () => {
    const { browser, page, panel, state, requests, errors } = await fixture({
      credentialStorageOptions: [{ id: 'session', available: true }, { id: 'env', available: true }],
    });
    const saves = () => requests.filter(request => request.path === '/api/ai/connection');
    const json = JSON.stringify({ type: 'service_account', project_id: 'fixture-vertex', client_email: 'test@example.invalid', private_key: 'synthetic-upload-fixture' });
    const upload = { name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from('\uFEFF' + json) };
    const general = page.locator('#wb-body > section').filter({ has: page.getByRole('heading', { name: 'AI Providers', exact: true }) });
    try {
      await panel.locator('summary').click();
      await panel.locator('select[name=mediaProviderPreset]').selectOption('vertex');
      const mode = panel.locator('select[name=mediaVertexAuth]');
      expect(await mode.inputValue()).toBe('express');
      await panel.locator('input[name=mediaApiKey]').fill('earlier-api-key');
      await mode.selectOption('service-account');
      const file = panel.locator('input[name=mediaServiceAccountJson]');
      const project = panel.locator('input[name=mediaVertexProjectId]');
      expect(await project.isEditable()).toBe(false);
      expect(await panel.locator('input[name=mediaApiKey]').isVisible()).toBe(false);
      expect(await panel.locator('input[name=mediaCredentialEnvVar]').isVisible()).toBe(false);
      expect(await panel.locator('input[name=mediaVertexLocation]').inputValue()).toBe('global');
      await file.setInputFiles(upload);
      await expect.poll(() => project.inputValue()).toBe('fixture-vertex');
      expect(saves()).toHaveLength(0);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0001');
      expect(saves()[0]?.body).toMatchObject({ serviceAccountJson: json, connection: { provider: 'vertex', protocol: 'vertex', vertexAuth: 'service-account', credentialStorage: 'env', vertexLocation: 'global', allowPrivateNetwork: false } });
      expect(saves()[0]?.body).not.toHaveProperty('apiKey');
      expect(saves()[0]?.body?.['connection']).not.toHaveProperty('credentialEnvVar');
      expect(saves()[0]?.body?.['connection']).not.toHaveProperty('vertexProjectId');
      expect(state.media.imageModel).toBe('auto');
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก' }).click();
      expect(await mode.inputValue()).toBe('service-account');
      expect(await project.inputValue()).toBe('fixture-vertex');
      expect(await file.inputValue()).toBe('');
      await panel.locator('input[name=mediaVertexLocation]').fill('europe-west4');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections[0]?.vertexLocation).toBe('europe-west4');
      expect(saves()[1]?.body).not.toHaveProperty('serviceAccountJson');

      await page.getByRole('button', { name: 'แก้ไข', exact: true }).click();
      expect(await general.locator('select[name=vertexAuth]').inputValue()).toBe('service-account');
      expect(await general.locator('input[name=vertexLocation]').inputValue()).toBe('europe-west4');
      await general.locator('select[name=storage]').selectOption('session');
      const save = general.getByRole('button', { name: 'บันทึก connection', exact: true });
      await save.click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('เลือกไฟล์ Service Account JSON');
      expect(saves()).toHaveLength(2);
      await general.locator('input[name=serviceAccountJson]').setInputFiles(upload);
      await save.click();
      await expect.poll(() => state.connections[0]?.credentialStorage).toBe('session');
      expect(saves()[2]?.body).toMatchObject({ serviceAccountJson: json, connection: { id: 'ai_fixture0001', vertexAuth: 'service-account', vertexLocation: 'europe-west4' } });
      const browserState = await page.evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage},body:document.body.innerHTML})');
      for (const secret of ['earlier-api-key', 'synthetic-upload-fixture', 'test@example.invalid']) {
        expect(browserState).not.toContain(secret);
        expect(JSON.stringify(state)).not.toContain(secret);
        expect(requests.filter(request => JSON.stringify(request).includes(secret)).every(request => request.path === '/api/ai/connection')).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('rejects invalid service account files locally and clears the selected file when changing authentication', async () => {
    const { browser, page, panel, requests, errors } = await fixture();
    try {
      await panel.locator('summary').click();
      await panel.locator('select[name=mediaProviderPreset]').selectOption('vertex');
      const mode = panel.locator('select[name=mediaVertexAuth]');
      const file = panel.locator('input[name=mediaServiceAccountJson]');
      await mode.selectOption('service-account');
      const save = panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true });
      for(const buffer of [Buffer.from('invalid-synthetic-content'), Buffer.alloc(32*1024+1)]){
        await file.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer });
        await save.click();
        await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('Service Account JSON');
      }
      expect(await page.locator('body').textContent()).not.toContain('invalid-synthetic-content');
      await mode.selectOption('express');
      expect(await file.inputValue()).toBe('');
      expect(await file.isVisible()).toBe(false);
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      await mode.selectOption('service-account');
      await file.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('invalid-synthetic-content') });
      await panel.locator('select[name=mediaProviderPreset]').selectOption('openai');
      expect(await mode.isVisible()).toBe(false);
      expect(await file.inputValue()).toBe('');
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe('https://api.openai.com/v1');
      expect(requests.filter(request => request.path === '/api/ai/connection')).toHaveLength(0);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('creates and edits a custom URL/key, retains blank-key credentials and offers explicit model selection', async () => {
    const { browser, page, panel, state, requests, errors } = await fixture();
    const key = 'synthetic-custom-ui-credential', replacementKey = 'synthetic-replacement-ui-credential';
    const endpoint = 'https://image-gateway.example/v1', changedEndpoint = 'https://alternate-images.example/api/v1';
    const saves = () => requests.filter(request => request.path === '/api/ai/connection');
    try {
      await panel.locator('summary').click();
      await panel.locator('select[name=mediaProviderPreset]').selectOption('custom');
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe('');
      expect(await panel.locator('input[name=mediaProviderModel]').inputValue()).toBe('auto');
      await panel.locator('input[name=mediaProviderName]').fill('Custom image fixture');
      await panel.locator('input[name=mediaBaseUrl]').fill(endpoint);
      await panel.locator('input[name=mediaProviderModel]').fill('');
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe(endpoint);
      await panel.locator('input[name=mediaApiKey]').fill(key);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.media.connectionId).toBe('ai_fixture0001');
      expect(state.media.imageModel).toBe('auto');
      expect(state.connections[0]).toMatchObject({ provider: 'custom', protocol: 'responses', baseUrl: endpoint, credentialPresent: true });
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      await panel.locator('input[name=mediaImageModel]').fill('manual-model');
      await panel.getByRole('button', { name: 'โหลดโมเดลสำหรับภาพ', exact: true }).click();
      await expect.poll(() => panel.locator('select[name=mediaModelPicker] option[value=fixture-image-b]').count()).toBe(1);
      expect(await panel.locator('input[name=mediaImageModel]').inputValue()).toBe('manual-model');
      await panel.locator('select[name=mediaModelPicker]').selectOption('fixture-image-b');
      expect(await panel.locator('input[name=mediaImageModel]').inputValue()).toBe('fixture-image-b');
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก', exact: true }).click();
      expect(await panel.locator('input[name=mediaBaseUrl]').inputValue()).toBe(endpoint);
      expect(await panel.locator('input[name=mediaProviderModel]').inputValue()).toBe('fixture-image-b');
      await panel.locator('input[name=mediaProviderName]').fill('Renamed custom fixture');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections[0]?.name).toBe('Renamed custom fixture');
      expect(state.connections).toHaveLength(1); expect(saves()).toHaveLength(2);
      expect(saves()[1]?.body).not.toHaveProperty('apiKey');
      expect(saves()[1]?.body?.['connection']).toMatchObject({ id: 'ai_fixture0001', provider: 'custom', baseUrl: endpoint });
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      await panel.getByRole('button', { name: 'แก้ไข connection ที่เลือก', exact: true }).click();
      await panel.locator('input[name=mediaBaseUrl]').fill(changedEndpoint);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('กรอก API key ใหม่');
      expect(saves()).toHaveLength(2);
      await panel.locator('input[name=mediaApiKey]').fill(replacementKey);
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections[0]?.baseUrl).toBe(changedEndpoint);
      expect(saves()).toHaveLength(3); expect(saves()[2]?.body?.['apiKey']).toBe(replacementKey);
      expect(saves()[2]?.body?.['connection']).toMatchObject({ id: 'ai_fixture0001', baseUrl: changedEndpoint });
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0001');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('');
      const storage = await page.evaluate('JSON.stringify({local:{...localStorage},session:{...sessionStorage}})');
      for (const secret of [key, replacementKey]) { expect(storage).not.toContain(secret); expect(JSON.stringify(state)).not.toContain(secret); }
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('automatically discovers models once per connection, deduplicates pending loads and preserves Auto/manual fallback', async () => {
    const connections: Connection[] = ['a', 'b', 'c'].map((name, index) => ({ id: `ai_fixture000${index + 1}`, name: `Image fixture ${name}`, provider: 'custom', protocol: 'responses', baseUrl: `https://images-${name}.example/v1`, enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false }));
    const counts = new Map<string, number>();
    let releaseA: (value: { data: Array<{ id: string }> }) => void = () => undefined;
    const first = new Promise<{ data: Array<{ id: string }> }>(resolve => { releaseA = resolve; });
    const { browser, page, panel, state, requests, errors } = await fixture({
      connections, media: { connectionId: 'ai_fixture0001', imageModel: 'auto' },
      models: async id => {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (id === 'ai_fixture0001') return first;
        if (id === 'ai_fixture0002') return { data: [{ id: 'b-image' }] };
        return { status: 404, error: 'Model listing is unavailable' };
      },
    });
    try {
      await expect.poll(() => counts.get('ai_fixture0001')).toBe(1);
      expect(await panel.locator('select[name=mediaModelPicker]').inputValue()).toBe('auto');
      await panel.getByRole('button', { name: 'โหลดโมเดลสำหรับภาพ', exact: true }).click();
      expect(counts.get('ai_fixture0001')).toBe(1);
      await panel.locator('select[name=mediaConnection]').selectOption('ai_fixture0002');
      await expect.poll(() => panel.locator('select[name=mediaModelPicker] option[value=b-image]').count()).toBe(1);
      const firstResponse = page.waitForResponse(response => response.url().endsWith('/api/ai/models/page') && response.request().postDataJSON()?.connectionId === 'ai_fixture0001');
      releaseA({ data: [{ id: 'a-image' }] }); await firstResponse;
      await panel.locator('select[name=mediaConnection]').selectOption('ai_fixture0001');
      await expect.poll(() => panel.locator('select[name=mediaModelPicker] option[value=a-image]').count()).toBe(1);
      await panel.locator('select[name=mediaConnection]').selectOption('ai_fixture0002');
      await expect.poll(() => panel.locator('select[name=mediaModelPicker] option[value=b-image]').count()).toBe(1);
      expect(await panel.locator('select[name=mediaModelPicker] option[value=a-image]').count()).toBe(0);
      expect(counts.get('ai_fixture0001')).toBe(1); expect(counts.get('ai_fixture0002')).toBe(1);
      expect(await panel.locator('input[name=mediaImageModel]').inputValue()).toBe('auto');
      await panel.locator('select[name=mediaConnection]').selectOption('ai_fixture0003');
      await expect.poll(() => panel.textContent()).toContain('กรอก Model ID เองได้');
      expect(counts.get('ai_fixture0003')).toBe(1);
      expect(await panel.locator('select[name=mediaModelPicker] option[value=auto]').count()).toBe(1);
      await panel.locator('input[name=mediaImageModel]').fill('manual-fallback-image');
      await panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true }).click();
      await expect.poll(() => state.media.imageModel).toBe('manual-fallback-image');
      await expect.poll(() => panel.locator('select[name=mediaConnection]').inputValue()).toBe('ai_fixture0003');
      await expect.poll(() => panel.textContent()).toContain('กรอก Model ID เองได้');
      expect(counts.get('ai_fixture0003')).toBe(1);
      await panel.getByRole('button', { name: 'โหลดโมเดลสำหรับภาพ', exact: true }).click();
      await expect.poll(() => counts.get('ai_fixture0003')).toBe(2);
      await panel.locator('select[name=mediaModelPicker]').selectOption('auto');
      expect(await panel.locator('input[name=mediaImageModel]').inputValue()).toBe('auto');
      await panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true }).click();
      await expect.poll(() => state.media.imageModel).toBe('auto');
      expect(counts.get('ai_fixture0003')).toBe(2);
      expect(requests.every(request => ['/api/ai/state', '/api/ai/media', '/api/ai/models/page', '/api/ai/media/status'].includes(request.path))).toBe(true);
      expect(errors).toEqual([]);
    } finally { releaseA({ data: [] }); await browser.close(); }
  });
  it('preserves a typed key on local validation failure and reports a committed provider when media selection fails', async () => {
    const original: Connection = { id: 'ai_fixture0001', name: 'Current media', provider: 'custom', protocol: 'responses', baseUrl: 'https://current-media.example/v1', enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false };
    const { browser, panel, page, state, requests, errors } = await fixture({ connections: [original], media: { connectionId: original.id, imageModel: 'original-image' }, failMediaSave: true, credentialStorageOptions: [{ id: 'session', available: true }, { id: 'env', available: true }] });
    try {
      await panel.locator('summary').click();
      await panel.locator('input[name=mediaProviderName]').fill('New provider');
      await panel.locator('input[name=mediaApiKey]').fill('synthetic-preserved-user-key');
      await panel.locator('input[name=mediaCredentialEnvVar]').fill('invalid-name');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('ชื่อตัวแปร Env');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe('synthetic-preserved-user-key');
      expect(requests.filter(request => request.path === '/api/ai/connection')).toHaveLength(0);
      await panel.locator('input[name=mediaCredentialEnvVar]').fill('DODO_NEW_MEDIA_KEY');
      await panel.getByRole('button', { name: 'บันทึก Provider สำหรับภาพ', exact: true }).click();
      await expect.poll(() => state.connections.length).toBe(2);
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('บันทึก Provider แล้ว แต่ยังเลือกใช้กับงานสื่อไม่ได้');
      expect(state.media.connectionId).toBe(original.id); expect(state.media.imageModel).toBe('original-image');
      expect(await panel.locator('input[name=mediaApiKey]').inputValue()).toBe(''); expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
  it('rejects a stale media tab and labels the connection check as metadata-only', async () => {
    const original: Connection = { id: 'ai_fixture0001', name: 'Current media', provider: 'custom', protocol: 'responses', baseUrl: 'https://current-media.example/v1', enabled: true, credentialPresent: true, credentialStorage: 'session', allowPrivateNetwork: false };
    const { browser, panel, page, state, requests, errors } = await fixture({ connections: [original], media: { connectionId: original.id, imageModel: 'original-image' } });
    try {
      await panel.getByRole('button', { name: 'ทดสอบการเชื่อมต่อ (ไม่สร้างภาพ)', exact: true }).click();
      await expect.poll(() => panel.textContent()).toContain('ไม่ได้ทดสอบสร้างภาพ วิดีโอ หรือเครดิต');
      expect(requests.filter(request => request.path === '/api/ai/media/check')).toHaveLength(1);
      state.media.revision = 1;
      await panel.locator('input[name=mediaImageModel]').fill('stale-image');
      await panel.getByRole('button', { name: 'บันทึก Creative Media', exact: true }).click();
      await expect.poll(() => page.locator('#wb-notice').textContent()).toContain('another session');
      expect(state.media.imageModel).toBe('original-image'); expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

  it('shows private owner job history and calls only explicit recovery/tracking controls', async () => {
    const { browser, page, panel, requests, errors } = await fixture({ jobs: [{ jobId: 'creative_fixture0001', kind: 'image', model: 'fixture-image', status: 'uncertain', progress: 0, createdAt: Date.now(), note: 'Existing generated output can be recovered', error: 'RECEIPT_PERSISTENCE_FAILED', diagnostics: { outcome: 'unknown', requestId: 'fixture-request-1' } }] });
    try {
      await panel.getByRole('button', { name: 'โหลดประวัติงาน', exact: true }).click();
      await expect.poll(() => panel.textContent()).toContain('creative_fixture0001');
      expect(await panel.textContent()).toContain('fixture-request-1');
      await panel.getByRole('button', { name: 'กู้การบันทึกผลเดิม', exact: true }).click();
      await expect.poll(() => requests.filter(request => request.path.endsWith('/control')).length).toBe(1);
      expect(requests.find(request => request.path.endsWith('/control'))?.body).toEqual({ action: 'retry_save' });
      const namespaceRequest=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/ai/media/jobs'&&new URL(response.url()).searchParams.get('projectId')==='prj_fixture0001');
      await panel.locator('select[name=mediaHistoryProject]').selectOption('prj_fixture0001');
      await namespaceRequest;
      await expect.poll(() => panel.getByRole('button', { name: 'หยุดติดตามในเครื่อง', exact: true }).count()).toBe(1);
      await panel.getByRole('button', { name: 'หยุดติดตามในเครื่อง', exact: true }).click();
      await expect.poll(() => requests.filter(request => request.path.endsWith('/control')).length).toBe(2);
      expect(requests.filter(request => request.path.includes('/images/') || request.path.endsWith('/image_generate'))).toEqual([]);
      expect(requests.filter(request=>request.path.endsWith('/control')).at(-1)?.body).toEqual({action:'stop_tracking',projectId:'prj_fixture0001'});
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });

});
