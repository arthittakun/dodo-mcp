import type { Store } from '../../store/store.js';
import path from 'node:path';
import fs from 'node:fs';
import { digestOf, newId, sha256Bytes } from '../../util/hash.js';
import { DodoError } from '../../errors.js';
import { AICredentials, type CredentialStorage } from './credentials.js';
import { defaultEnvVariable, validateEnvVariable } from './envCredentials.js';
import { AILimits, PRESETS, ProviderInput, ProfileInput, ProjectAIInput, type Provider, type Profile, type ProjectAI } from './contracts.js';
import { validateEndpoint, providerRequest, waitForProvider } from './network.js';
import { generate } from './adapters.js';
import { isVertexImageModel, normalizeVertexModel, vertexCatalog, vertexImageModelAvailable, vertexModelAction, vertexPublisherModelId, vertexPublisherModelsPath, VERTEX_BASE_URL } from './vertex.js';
import { isVertexCredential, parseVertexServiceAccount, VertexAccessTokens } from './vertexServiceAccount.js';
import { assertVertexSelection, CREATIVE_IMAGE_PRESETS, CREATIVE_MEDIA_DEFAULTS, CreativeModelId, CreativeSettingsInput, CreativeSettingsPatchInput, isCreativeConnection, supportsCreativeVideoConnection, type CreativeSettings } from '../multimodal/creativeSettings.js';
export class AISettings {
  readonly credentials: AICredentials;
  private readonly vertexTokens = new VertexAccessTokens();
  private readonly persistentEnvAvailable: boolean;
  private readonly users = new Map<string, number>();
  private readonly editing = new Set<string>();
  lease(id: string): () => void {
    if (this.editing.has(id)) throw new DodoError('CONFLICT', 'provider credentials are being changed');
    this.users.set(id,(this.users.get(id) ?? 0)+1);
    let released = false;
    return () => { if (!released) { released = true; this.users.set(id,(this.users.get(id) ?? 1)-1); } };
  }
  private edit(id: string): () => void {
    if (this.editing.has(id) || this.users.get(id)) throw new DodoError('CONFLICT', 'provider is in use; pause or finish its runs before changing credentials');
    this.editing.add(id); return () => { this.editing.delete(id); };
  }
  constructor(readonly store: Store, readonly ports: number[]) {
    this.persistentEnvAvailable = store.db.name !== ':memory:' && store.db.name.length > 0;
    this.credentials = new AICredentials(this.persistentEnvAvailable ? path.join(fs.realpathSync.native(path.dirname(path.resolve(store.db.name))), 'credentials', 'ai') : undefined);
  }
  list<T>(kind: string): T[] { return (this.store.db.prepare('SELECT payload FROM ai_settings WHERE kind=? ORDER BY id LIMIT 1000').all(kind) as Array<{ payload: string }>).map(r => JSON.parse(r.payload) as T); }
  get<T>(kind: string, id: string): T | undefined { const r = this.store.db.prepare('SELECT payload FROM ai_settings WHERE kind=? AND id=?').get(kind, id) as { payload: string } | undefined; return r ? JSON.parse(r.payload) as T : undefined; }
  put(kind: string, id: string, payload: unknown): void { this.store.db.prepare('INSERT INTO ai_settings VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(kind, id, JSON.stringify(payload), Date.now()); }
  private credentialUpdatePending(id: string): boolean { return this.store.db.prepare("SELECT 1 FROM ai_settings WHERE kind='credential-update' AND id=?").get(id) !== undefined; }
  close(): void {
    this.vertexTokens.clear();
    this.credentials.close();
  }
  private credentialConfiguration(c: Provider): string {
    return digestOf({ id: c.id, baseUrl: c.baseUrl, protocol: c.protocol, storage: c.credentialStorage, envVar: c.credentialEnvVar ?? null,
      ...(c.vertexAuth ? { auth: c.vertexAuth, project: c.vertexProjectId, location: c.vertexLocation } : {}) });
  }
  private credentialReentryRequired(): DodoError { return new DodoError('AUTH_REQUIRED', 'provider credentials need to be entered again before this connection can be used', { recovery: 'Edit the connection, confirm its settings and enter its API key again or upload its Service Account JSON' }); }
  limits() { return AILimits.parse(this.get('settings','limits') ?? {}); }
  saveLimits(raw: unknown) { const value = AILimits.parse(raw); this.put('settings','limits',value); return value; }
  media(): CreativeSettings {
    const value = CreativeSettingsInput.parse(this.get('settings', 'creative-media') ?? {});
    return { ...value, enabled: Boolean(value.connectionId), allowImageUpload: true, projectIds: [], revision: this.get<number>('revision', 'creative-media') ?? 0 };
  }
  saveMedia(raw: unknown, actor: { principal?: string; workspaceId?: string } = {}): CreativeSettings {
    const { expectedRevision, revision, ...patch } = CreativeSettingsPatchInput.parse(raw);
    if (expectedRevision !== undefined && revision !== undefined && expectedRevision !== revision) throw new DodoError('INVALID_INPUT', 'media revision fields disagree');
    return this.store.db.transaction(() => {
      const current = this.media(), expected = expectedRevision ?? revision;
      if (expected !== undefined && expected !== current.revision) throw new DodoError('CONFLICT', 'Creative Media changed in another session; refresh and apply your changes again', { detail: { currentRevision: current.revision }, recovery: 'Refresh Creative Media to review the latest settings before saving' });
      const { revision: _revision, ...saved } = current;
      const value = CreativeSettingsInput.parse({ ...saved, ...patch, ...(patch.connectionId === null ? { videoEnabled: false, enabled: false } : {}) });
      const connection = value.connectionId ? this.get<Provider>('connection', value.connectionId) : undefined;
      if (value.enabled || value.connectionId || value.videoEnabled) {
        if (!connection || !isCreativeConnection(connection)) throw new DodoError('INVALID_INPUT', 'select an enabled image connection using OpenAI-compatible Images, Gemini or Vertex AI');
        if (value.videoEnabled && !supportsCreativeVideoConnection(connection)) throw new DodoError('NOT_SUPPORTED', connection.protocol === 'vertex'
          ? 'select an OpenAI-compatible video provider for video operations'
          : 'compatibility video requires an OpenAI-compatible video protocol; the official OpenAI Videos API is retired');
      }
      if (connection?.protocol === 'vertex') {
        value.imageModel = value.imageModel.toLowerCase() === 'auto' ? 'auto' : normalizeVertexModel(value.imageModel);
        assertVertexSelection(connection, value.imageModel, value.imageSize);
      } else value.imageSize = '1K';
      const normalized = { ...value, enabled: Boolean(value.connectionId), allowImageUpload: true, projectIds: [] };
      const changedFields = Object.keys(normalized).filter(field => digestOf(normalized[field as keyof typeof normalized]) !== digestOf(saved[field as keyof typeof saved]));
      const nextRevision = current.revision + 1;
      this.put('settings', 'creative-media', normalized);
      this.put('revision', 'creative-media', nextRevision);
      this.store.audit({ principal: actor.principal ?? 'local-settings-owner', ...(actor.workspaceId ? { workspaceId: actor.workspaceId } : {}), tool: 'settings.creative-media', refId: 'creative-media', inputDigest: digestOf({ changedFields, revision: nextRevision }), result: `revision=${nextRevision};fields=${changedFields.join(',') || 'none'}` });
      return { ...normalized, revision: nextRevision };
    }).immediate();
  }
  credentialState(id: string): { present: boolean; needsReentry: boolean } {
    const c = this.get<Provider>('connection', id);
    if (!c) return { present: false, needsReentry: false };
    const binding = this.get<{ fingerprint: string; configuration: string }>('credential-binding', c.id);
    const present = c.credentialStorage === 'session' ? this.credentials.hasSession(c.id)
      : c.credentialStorage === 'env' ? Boolean(binding && this.credentials.hasEnv(c.id, c.credentialEnvVar, binding.fingerprint))
        : process.platform === 'darwin' && this.get('credential', c.id) === true;
    const needsReentry = this.credentialUpdatePending(c.id) || (binding !== undefined && binding.configuration !== this.credentialConfiguration(c)) || (c.credentialStorage === 'env' && !present) || (c.vertexAuth !== undefined && !binding);
    return { present: !needsReentry && present, needsReentry };
  }
  state() {
    const connections = this.list<Provider>('connection').map(c => {
      const credential = this.credentialState(c.id);
      return { ...c, credentialPresent: credential.present, credentialNeedsReentry: credential.needsReentry };
    });
    return { presets: PRESETS, connections, credentialStorageOptions: [{ id: 'session', available: true }, { id: 'env', available: this.persistentEnvAvailable }, { id: 'keychain', available: process.platform === 'darwin' }], metadata: this.list('metadata'), probes: this.list('probe'), profiles: this.list<Profile>('profile'), permissions: this.list<ProjectAI>('project'), limits: this.limits(), media: this.media(), mediaDefaults: CREATIVE_MEDIA_DEFAULTS, mediaPresets: CREATIVE_IMAGE_PRESETS };
  }
  async saveConnection(raw: unknown, key?: string, serviceAccountJson?: string): Promise<Provider> {
    const input = ProviderInput.parse(raw); const { credentialEnvVar, ...fields } = input;
    const id = input.id ?? newId('ai');
    const c: Provider = { ...fields, id, ...(input.credentialStorage === 'env' ? { credentialEnvVar: validateEnvVariable(credentialEnvVar ?? defaultEnvVariable(id)) } : {}) };
    const done = this.edit(c.id);
    let credentialUpdating = false;
    try {
    const previous = this.get<Provider>('connection', c.id);
    if (c.vertexAuth === 'service-account') {
      if (c.protocol !== 'vertex' || key !== undefined || (credentialEnvVar && credentialEnvVar !== defaultEnvVariable(id))) {
        throw new DodoError('INVALID_INPUT', 'Vertex service accounts require a JSON upload and dedicated storage');
      }
      const account = serviceAccountJson === undefined ? undefined : parseVertexServiceAccount(serviceAccountJson);
      const projectId = account?.projectId ?? previous?.vertexProjectId;
      if (!projectId || (!account && previous?.vertexAuth !== 'service-account')) throw new DodoError('AUTH_REQUIRED', 'upload a Vertex AI Service Account JSON file');
      if (c.vertexProjectId !== undefined && c.vertexProjectId !== projectId) throw new DodoError('INVALID_INPUT', 'Vertex AI project must match the uploaded service account');
      c.vertexProjectId = projectId;
      c.vertexLocation ??= previous?.vertexLocation ?? 'global';
      key = account?.credential;
    } else if (serviceAccountJson !== undefined || (key && isVertexCredential(key))) {
      throw new DodoError('INVALID_INPUT', 'select Vertex AI Service Account authentication to upload a JSON credential');
    }
    validateEndpoint(c, this.ports);
    if (c.protocol === 'vertex') c.baseUrl = VERTEX_BASE_URL;
    const media = this.media();
    if (media.enabled && media.connectionId === c.id && !isCreativeConnection(c)) throw new DodoError('CONFLICT', 'disable creative media or select another connection before disabling/changing this provider protocol');
    if (media.videoEnabled && media.connectionId === c.id && !supportsCreativeVideoConnection(c)) throw new DodoError('CONFLICT', 'disable compatibility video before changing to a connection without video support');
    if (this.credentialUpdatePending(c.id) && !key) throw this.credentialReentryRequired();
    if (previous && (previous.baseUrl !== c.baseUrl || previous.protocol !== c.protocol || previous.vertexAuth !== c.vertexAuth || previous.credentialStorage !== c.credentialStorage || previous.credentialEnvVar !== c.credentialEnvVar) && !key) throw new DodoError('INVALID_INPUT', 'endpoint/protocol/storage/Env reference change requires entering credentials again; old keys are never forwarded');
    let confirmedKey: string | undefined;
    if (!key && previous && c.vertexAuth) {
      // A location change can reuse the same verified Google project credential.
      confirmedKey = await this.storedCredential(previous, true);
    } else if (!key && c.credentialStorage === 'env' && c.enabled) {
      confirmedKey = await this.credentials.get(c.id, c.credentialStorage, c.credentialEnvVar);
      if (!confirmedKey || isVertexCredential(confirmedKey)) throw new DodoError('AUTH_REQUIRED', 'enter an API key to save permanently, or name an existing server environment variable');
    }
    if (key) {
      // Commit the quarantine before touching an external credential store. A crash
      // or later metadata failure must never pair the new key with the old URL.
      this.put('credential-update', c.id, { storage: c.credentialStorage, ...(c.credentialEnvVar ? { envVar: c.credentialEnvVar } : {}) });
      credentialUpdating = true;
      this.vertexTokens.invalidate(c.id);
      await this.credentials.set(c.id, c.credentialStorage, key, c.credentialEnvVar); confirmedKey = key;
    }
    this.store.db.transaction(() => {
      this.put('connection', c.id, c);
      if (confirmedKey !== undefined) {
        this.put('credential', c.id, true);
        this.put('credential-binding', c.id, { fingerprint: sha256Bytes(confirmedKey), configuration: this.credentialConfiguration(c) });
      }
    }).immediate();
    if (previous && key && previous.credentialStorage !== c.credentialStorage && this.get('credential',c.id)) await this.credentials.delete(c.id, previous.credentialStorage, previous.credentialEnvVar);
    if (credentialUpdating) this.store.db.prepare("DELETE FROM ai_settings WHERE kind='credential-update' AND id=?").run(c.id);
    return c;
    } catch (error) { if (credentialUpdating) throw this.credentialReentryRequired(); throw error; }
    finally { done(); }
  }
  saveProfile(raw: unknown): Profile {
    const v = ProfileInput.parse(raw), connection = this.get<Provider>('connection', v.connectionId);
    if (!connection) throw new DodoError('NOT_FOUND', 'unknown provider connection');
    const p = { ...v, id: v.id ?? newId('profile'), model: connection.protocol === 'vertex' ? normalizeVertexModel(v.model) : v.model };
    this.put('profile', p.id, p); return p;
  }
  savePermission(raw: unknown): ProjectAI { const p = ProjectAIInput.parse(raw); for (const id of p.profileIds) if (!this.get('profile', id)) throw new DodoError('NOT_FOUND', 'unknown profile'); this.put('project', p.projectId, p); return p; }
  async remove(kind: 'connection' | 'profile', id: string): Promise<void> {
    const done = kind === 'connection' ? this.edit(id) : () => undefined;
    try {
    if (kind === 'connection') {
      if (this.media().connectionId === id) throw new DodoError('CONFLICT', 'clear or change the creative media connection before removing it');
      if (this.list<Profile>('profile').some(p => p.connectionId === id)) throw new DodoError('CONFLICT', 'remove profiles using this connection first');
      const c = this.get<Provider>('connection', id);
      const pending = this.get<{ storage?: CredentialStorage; envVar?: string }>('credential-update', id);
      this.vertexTokens.invalidate(id);
      if (c?.credentialStorage === 'env' || pending?.storage === 'env') await this.credentials.deleteOwnedEnv(id);
      if (c && c.credentialStorage !== 'env' && this.get('credential', id)) await this.credentials.delete(id, c.credentialStorage, c.credentialEnvVar);
      if (pending?.storage && pending.storage !== 'env' && (!c || pending.storage !== c.credentialStorage)) await this.credentials.delete(id, pending.storage, pending.envVar);
    }
    this.store.db.transaction(() => {
      this.store.db.prepare('DELETE FROM ai_settings WHERE kind=? AND id=?').run(kind, id);
      if (kind === 'connection') {
        this.store.db.prepare("DELETE FROM ai_settings WHERE kind='credential' AND id=?").run(id);
        this.store.db.prepare("DELETE FROM ai_settings WHERE kind='credential-update' AND id=?").run(id);
        this.store.db.prepare("DELETE FROM ai_settings WHERE kind='credential-binding' AND id=?").run(id);
      }
    }).immediate();
    } finally { done(); }
  }
  connection(id: string): Provider { if (this.credentialUpdatePending(id)) throw this.credentialReentryRequired(); const c = this.get<Provider>('connection', id); if (!c?.enabled) throw new DodoError('NOT_SUPPORTED', 'provider connection is missing or disabled'); return c; }
  private credentialBinding(connection: Provider, editing = false) {
    const current = editing ? this.get<Provider>('connection', connection.id) : this.connection(connection.id);
    if (!current || digestOf(current) !== digestOf(connection)) throw this.credentialReentryRequired();
    const binding = this.get<{ fingerprint: string; configuration: string }>('credential-binding', connection.id);
    if ((connection.credentialStorage === 'env' || connection.vertexAuth) && !binding) throw this.credentialReentryRequired();
    if (binding && binding.configuration !== this.credentialConfiguration(connection)) throw this.credentialReentryRequired();
    return binding;
  }
  assertCredential(connection: Provider, key: string): void {
    const binding = this.credentialBinding(connection);
    if (connection.vertexAuth) {
      if (!binding || !connection.vertexProjectId || !this.vertexTokens.matches(connection.id, connection.vertexProjectId, binding.fingerprint, key)) throw this.credentialReentryRequired();
    } else if (isVertexCredential(key) || (binding && binding.fingerprint !== sha256Bytes(key))) throw this.credentialReentryRequired();
  }
  private async storedCredential(connection: Provider, editing = false): Promise<string> {
    const key = await this.credentials.get(connection.id, connection.credentialStorage, connection.credentialEnvVar);
    const binding = this.credentialBinding(connection, editing);
    if (Boolean(connection.vertexAuth) !== isVertexCredential(key) || (binding && binding.fingerprint !== sha256Bytes(key))) throw this.credentialReentryRequired();
    return key;
  }
  async credential(connection: Provider): Promise<string> {
    const key = await this.storedCredential(connection);
    if (!connection.vertexAuth) return key;
    validateEndpoint(connection, this.ports);
    const token = await this.vertexTokens.get(connection.id, connection.vertexProjectId!, key);
    this.assertCredential(connection, token);
    return token;
  }
  async models(id: string, options: { signal?: AbortSignal | undefined; beforeSend?: (() => void) | undefined } = {}) {
    return (await this.modelsPage(id, options)).models;
  }
  /** Collect bounded provider pages. Express has no listing endpoint. */
  async modelsPage(id: string, options: { signal?: AbortSignal | undefined; beforeSend?: (() => void) | undefined } = {}) {
    const release = this.lease(id), controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), 15000); timeout.unref();
    try {
      const c = this.connection(id);
      const vertex = c.protocol === 'vertex';
      const models: Array<{ id: string; mediaHint?: 'image' | 'unknown' }> = [], seen = new Set<string>(), cursors = new Set<string>();
      let suffix = vertex ? vertexPublisherModelsPath() : c.protocol === 'ollama' ? 'tags' : 'models';
      let pages = 0, totalBytes = 0, truncated = false, rejectedIds = 0;
      const catalog = (reason: string) => ({
        models: vertexCatalog(c), source: 'catalog' as const, truncated, pages, rejectedIds, nextCursor: null,
        note: reason + ' Showing documented Vertex AI suggestions. Account access and image generation have not been verified.',
      });
      if (vertex) {
        validateEndpoint(c, this.ports);
        if (signal.aborted) throw new DodoError('NOT_SUPPORTED', 'model listing was canceled');
        options.beforeSend?.();
        if (signal.aborted) throw new DodoError('NOT_SUPPORTED', 'model listing was canceled');
        if (!c.vertexAuth) return catalog('Vertex AI Express does not offer live model listing.');
      }
      const key = await waitForProvider(this.credential(c), signal);
      for (; pages < 10; ) {
        const response = await providerRequest(c, suffix, key, undefined, this.ports, signal, undefined, () => { this.assertCredential(c, key); options.beforeSend?.(); });
        pages++; totalBytes += Buffer.byteLength(response.text);
        if (vertex && response.status === 401) throw new DodoError('AUTH_REQUIRED', 'Vertex AI rejected the service account access token', { detail: { httpStatus: response.status } });
        if (vertex && response.status >= 400) {
          if (models.some(model => model.mediaHint === 'image')) { truncated = true; break; }
          return catalog(`Vertex AI Model Garden listing unavailable (HTTP ${response.status}).`);
        }
        if (response.status === 401 || response.status === 403) throw new DodoError('AUTH_REQUIRED', 'model listing authentication failed; edit the connection and confirm its API key', { detail: { httpStatus: response.status } });
        if (response.status >= 400) throw new DodoError('NOT_SUPPORTED', 'model listing is unavailable; enter a supported model ID manually', { detail: { httpStatus: response.status } });
        if (key && response.text.includes(key)) throw new DodoError('FORBIDDEN', 'provider echoed credentials; response discarded');
        if (totalBytes > 8 * 1024 * 1024) { truncated = true; break; }
        let parsed: { data?: unknown; models?: unknown; publisherModels?: unknown; nextPageToken?: unknown; next_page_token?: unknown; next_cursor?: unknown; nextCursor?: unknown; has_more?: unknown; last_id?: unknown };
        try { parsed = JSON.parse(response.text) as typeof parsed; } catch { throw new DodoError('NOT_SUPPORTED', 'model listing returned an unsupported response'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new DodoError('NOT_SUPPORTED', 'model listing returned an unsupported response');
        if (key && JSON.stringify(parsed).includes(key)) throw new DodoError('FORBIDDEN', 'provider echoed credentials; response discarded');
        const entries = vertex ? parsed.publisherModels ?? [] : parsed.data ?? parsed.models;
        if (!Array.isArray(entries)) throw new DodoError('NOT_SUPPORTED', 'model listing returned an unsupported response');
        for (const value of entries) {
          if (!value || typeof value !== 'object') { rejectedIds++; continue; }
          const entry = value as { id?: unknown; name?: unknown; model?: unknown }, raw = entry.id ?? entry.name ?? entry.model;
          const candidate = vertex ? vertexPublisherModelId(entry.name)
            : typeof raw === 'string' ? (c.protocol === 'gemini' ? raw.replace(/^models\//, '') : raw) : '';
          if (!CreativeModelId.safeParse(candidate).success || candidate.trim() !== candidate) { rejectedIds++; continue; }
          if (vertex && (!candidate.startsWith('gemini-') || !vertexImageModelAvailable(c, candidate))) continue;
          if (seen.has(candidate)) continue;
          if (models.length >= 2000) { truncated = true; break; }
          seen.add(candidate);
          models.push(vertex ? { id: candidate, mediaHint: isVertexImageModel(candidate) ? 'image' : 'unknown' } : { id: candidate });
        }
        let cursor: unknown, parameter: string;
        if (vertex || c.protocol === 'gemini') { cursor = parsed.nextPageToken ?? parsed.next_page_token; parameter = 'pageToken'; }
        else if (typeof parsed.next_cursor === 'string' || typeof parsed.nextCursor === 'string') { cursor = parsed.next_cursor ?? parsed.nextCursor; parameter = 'cursor'; }
        else { cursor = parsed.has_more === true ? parsed.last_id ?? (entries.at(-1) as { id?: unknown } | undefined)?.id : undefined; parameter = 'after'; }
        const more = parsed.has_more === true || (typeof cursor === 'string' && cursor.length > 0);
        if (truncated || !more) break;
        if (models.length >= 2000 || pages >= 10 || typeof cursor !== 'string' || !cursor.length || cursor.length > 2048 || /[\x00-\x1f\x7f]/.test(cursor) || cursors.has(cursor)) { truncated = true; break; }
        cursors.add(cursor); suffix = vertex ? vertexPublisherModelsPath(cursor) : 'models?' + new URLSearchParams({ [parameter]: cursor }).toString();
      }
      if (vertex) {
        if (!models.some(model => model.mediaHint === 'image')) return catalog(`Model Garden returned no eligible Gemini image models for ${c.vertexLocation}.`);
        return { models, source: 'vertex' as const, truncated, pages, rejectedIds, nextCursor: null,
          note: `Vertex AI Model Garden publisher models for ${c.vertexLocation}. ${truncated ? 'The list may be incomplete. ' : ''}Account access, image generation and billing have not been verified.` };
      }
      return { models, truncated, pages, rejectedIds, nextCursor: null, note: truncated ? 'Provider model collection reached its bounded page/size limit; some models may be omitted. Explicit known model IDs remain usable.' : 'Provider model pages loaded; model names do not prove image/video capability or account credits.' };
    } catch (error) {
      if (signal.aborted && error instanceof DodoError && error.code === 'CONFLICT') throw new DodoError('NOT_SUPPORTED', 'model listing timed out or was canceled; retry listing or enter a model ID manually');
      throw error;
    } finally { clearTimeout(timeout); release(); }
  }
  async checkMediaConnection(id: string) {
    const startedAt = Date.now(), credential = this.credentialState(id), connection = this.connection(id);
    if (connection.protocol === 'vertex') {
      const catalog = vertexCatalog(connection);
      const model = vertexImageModelAvailable(connection, 'gemini-3.1-flash-image') ? 'gemini-3.1-flash-image' : catalog.find(item => item.mediaHint === 'image')?.id;
      if (!model) throw new DodoError('NOT_SUPPORTED', 'No documented Gemini image model in this location for the connection check. Choose global for Nano Banana models.');
      await this.checkVertexKey(connection, model);
      return { checkedAt: Date.now(), latencyMs: Date.now() - startedAt, credentialPresent: true, modelCount: catalog.length, source: 'catalog' as const, truncated: false, providerPages: 0, inferenceTested: false as const, billingVerified: false as const, note: `Vertex AI accepted a synthetic token count on ${model}. Model suggestions come from the catalog. Image generation, access to other models and billing were not tested.` };
    }
    const result = await this.modelsPage(id);
    return { checkedAt: Date.now(), latencyMs: Date.now() - startedAt, credentialPresent: credential.present, modelCount: result.models.length, truncated: result.truncated, providerPages: result.pages, inferenceTested: false as const, billingVerified: false as const, note: 'Authenticated model metadata only. No image was generated; image/video capability, account credits and inference success are not verified.' };
  }
  private async checkVertexKey(connection: Provider, model: string): Promise<void> {
    const release = this.lease(connection.id);
    const signal = AbortSignal.timeout(15000);
    try {
      const key = await waitForProvider(this.credential(connection), signal);
      if (!key) throw new DodoError('AUTH_REQUIRED', 'configure Vertex AI credentials');
      const response = await providerRequest(connection, vertexModelAction(model, 'countTokens'), key,
        { contents: [{ role: 'user', parts: [{ text: 'DODO connection check' }] }] },
        this.ports, signal, undefined, () => this.assertCredential(connection, key));
      if (response.text.includes(key)) throw new DodoError('FORBIDDEN', 'provider echoed credentials; response discarded');
      if (response.status === 401 || response.status === 403 || (response.status === 400 && response.text.includes('"API_KEY_INVALID"'))) {
        throw new DodoError('AUTH_REQUIRED', 'Vertex AI rejected the credentials or model permissions', { detail: { httpStatus: response.status } });
      }
      if (response.status < 200 || response.status >= 300) throw new DodoError('NOT_SUPPORTED', 'Vertex AI token count failed; check access to the suggested image model and its quota', { detail: { httpStatus: response.status } });
      let data: { totalTokens?: unknown } | null;
      try { data = JSON.parse(response.text) as typeof data; } catch { throw new DodoError('NOT_SUPPORTED', 'Vertex AI returned an invalid token count'); }
      if (typeof data?.totalTokens !== 'number' || !Number.isSafeInteger(data.totalTokens) || data.totalTokens < 0) throw new DodoError('NOT_SUPPORTED', 'Vertex AI returned an invalid token count');
    } catch (error) {
      if (signal.aborted) throw new DodoError('TIMEOUT', 'Vertex AI token count timed out; retry the connection check');
      throw error;
    } finally { release(); }
  }
  async inspectModel(profileId: string) {
    const p = this.get<Profile>('profile',profileId); if (!p) throw new DodoError('NOT_FOUND','unknown profile');
    const release = this.lease(p.connectionId);
    try {
      const c = this.connection(p.connectionId), key = await this.credential(c);
      if (c.protocol !== 'ollama') throw new DodoError('NOT_SUPPORTED','metadata inspection is available for Ollama; use model listing and explicit inference/tool tests for this protocol');
      const response = await providerRequest(c,'show',key,{model:p.model,verbose:false},this.ports, undefined, undefined, () => this.assertCredential(c, key));
      if (response.status >= 400 || (key && response.text.includes(key))) throw new DodoError('NOT_SUPPORTED','model metadata unavailable');
      let m: {remote_host?:unknown;remote_model?:unknown;details?:{format?:string};model_info?:Record<string,unknown>;capabilities?:unknown[]};
      try { m = JSON.parse(response.text) as typeof m; } catch { throw new DodoError('NOT_SUPPORTED','invalid model metadata'); }
      const host = new URL(c.baseUrl).hostname;
      const local = ['127.0.0.1','localhost','[::1]'].includes(host) && !m.remote_host && !m.remote_model && !/-cloud(?::|$)/i.test(p.model) && m.details?.format === 'gguf' && Number(m.model_info?.['general.parameter_count']) > 0;
      const result = {profileId,model:p.model,location:local?'local':'remote-or-unknown',capabilities:(m.capabilities ?? []).filter(v=>typeof v==='string').slice(0,30),checkedAt:Date.now(),configuration:digestOf({profile:p,connection:c}),liveInferenceTested:false};
      this.put('metadata',p.id,result); return result;
    } finally { release(); }
  }
  localVerified(p: Profile, c: Provider): boolean {
    const m = this.get<{location:string;configuration:string;checkedAt:number}>('metadata',p.id);
    return p.inferenceLocation === 'local' && m?.location === 'local' && m.configuration === digestOf({profile:p,connection:c}) && m.checkedAt > Date.now()-300000;
  }
  async probe(profileId: string, mode: 'inference' | 'tools') {
    const p = this.get<Profile>('profile', profileId); if (!p) throw new DodoError('NOT_FOUND', 'unknown profile');
    const release = this.lease(p.connectionId);
    try {
    const c = this.connection(p.connectionId); const key = await this.credential(c);
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 60000);
    try {
      const tools = mode === 'tools' ? [{ name: 'dodo_probe', description: 'Returns the number 1.', parameters: { type: 'object', properties: { value: { type: 'integer', const: 1 } }, required: ['value'], additionalProperties: false } }] : [];
      const first = await generate(c, { ...p, maxOutputTokens: 256 }, key, { task: mode === 'tools' ? 'Call dodo_probe once with value 1, then report its returned value.' : 'Reply with OK.', instructions: 'This is a synthetic connection test. No project data is supplied.', turns: [], tools }, this.ports, controller.signal, undefined, () => this.assertCredential(c, key));
      if (mode === 'tools') {
        if (first.calls.length !== 1 || first.calls[0]?.name !== 'dodo_probe' || first.calls[0].args.value !== 1) throw new DodoError('NOT_SUPPORTED', 'model did not complete the synthetic tool call');
        const second = await generate(c, { ...p, maxOutputTokens: 256 }, key, { task: 'Call dodo_probe once with value 1, then report its returned value.', instructions: 'Report the tool result.', tools: c.protocol === 'vertex' ? tools : [], turns: [{ reply: first, results: [{ id: first.calls[0].id, name: 'dodo_probe', content: '1' }] }] }, this.ports, controller.signal, undefined, () => this.assertCredential(c, key));
        if (second.calls.length || !second.text) throw new DodoError('NOT_SUPPORTED', 'tool result continuation failed');
      }
      const result = { profileId, mode, passed: true, checkedAt: Date.now(), connection: c.id, model: p.model, configuration:digestOf({profile:p,connection:c}) };
      this.put('probe', `${profileId}:${mode}`, result); return result;
    } finally { clearTimeout(timeout); }
    } finally { release(); }
  }
}
