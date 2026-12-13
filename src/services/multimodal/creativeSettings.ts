import { z } from 'zod';
import type { Provider } from '../ai/contracts.js';
import { VERTEX_BASE_URL, VERTEX_IMAGE_MODELS } from '../ai/vertex.js';
import { DodoError } from '../../errors.js';

/** Public defaults only. Private test endpoints and credentials never belong in this configuration. */
export const CREATIVE_MEDIA_DEFAULTS = {
  provider: 'openai',
  name: 'OpenAI Media',
  protocol: 'responses',
  baseUrl: 'https://api.openai.com/v1',
  imageModel: 'auto',
  videoModel: '',
} as const;

/** Public starting points for image connections. */
export const CREATIVE_IMAGE_PRESETS = [
  { id: 'openai', name: 'OpenAI', provider: 'openai', protocol: 'responses', baseUrl: 'https://api.openai.com/v1', imageModel: 'auto' },
  { id: 'gemini', name: 'Google Gemini', provider: 'gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', imageModel: 'auto' },
  { id: 'vertex', name: 'Google Cloud Vertex AI', provider: 'vertex', protocol: 'vertex', baseUrl: VERTEX_BASE_URL, imageModel: 'auto' },
  { id: 'custom', name: 'OpenAI-compatible / Custom', provider: 'custom', protocol: 'responses', baseUrl: '', imageModel: 'auto' },
] as const;

const GEMINI_IMAGE_MODELS = ['gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3-pro-image', 'gemini-2.5-flash-image'] as const;
const COMPATIBLE_IMAGE_MODELS = [
  'gpt-image-2.5-flare', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-sunburst',
  'gpt-image-2', 'gpt-image-1.5', '2k-gpt-image-2', 'gpt-image-2.6-flare-4k', 'gpt-image-2.6-4k', '4k-gpt-image-2',
  ...GEMINI_IMAGE_MODELS, 'gemini-3.0-pro-image',
] as const;

const IMAGE_PROTOCOLS: readonly Provider['protocol'][] = ['responses', 'chat-completions', 'gemini', 'vertex'];

/** Pick one recognized image model from discovery, without retrying paid requests. */
export function resolveAutoImageModel(protocol: Provider['protocol'], ids: readonly string[]): string {
  if (!IMAGE_PROTOCOLS.includes(protocol)) throw new DodoError('NOT_SUPPORTED', 'Auto image selection requires a supported image protocol; select an image connection first');
  const preferences: readonly string[] = protocol === 'vertex' ? VERTEX_IMAGE_MODELS : protocol === 'gemini' ? GEMINI_IMAGE_MODELS : COMPATIBLE_IMAGE_MODELS;
  const nativeGoogle = protocol === 'gemini' || protocol === 'vertex';
  const candidates = [...new Set(ids.map(id => nativeGoogle ? id.replace(/^models\//, '') : id))]
    .filter(id => /^[a-zA-Z0-9_./:-]{1,200}$/.test(id)).sort();
  let selected: string | undefined, selectedRank = Number.POSITIVE_INFINITY;
  for (const id of candidates) {
    const canonical = nativeGoogle ? id.toLowerCase() : id.toLowerCase().replace(/^(?:openai|google)\//, '');
    const rank = preferences.indexOf(canonical);
    if (rank >= 0 && rank < selectedRank) { selected = id; selectedRank = rank; }
  }
  if (selected === undefined) throw new DodoError('NOT_SUPPORTED', 'Auto could not find a recognized image model in this connection; choose a supported Model ID manually');
  return selected;
}

/** Model IDs are request data; URLs, credentials and endpoint overrides are not accepted. */
export const CreativeModelId = z.string().trim().min(1).max(200).regex(/^(?!.*:\/\/)[a-zA-Z0-9_./:-]+$/);
const Model = CreativeModelId;

/** A display hint only. A name never proves that an endpoint supports an operation. */
export function creativeModelHint(id: string): 'image' | 'video' | 'unknown' {
  const name = id.toLowerCase();
  if (/(?:image|imagen|flux|stable[-_.]?diffusion|sdxl|dall[-_.]?e|midjourney|ideogram|recraft|nano[-_.]?banana)/.test(name)) return 'image';
  if (/(?:^|[./:_-])(?:video|sora|veo|kling|wan|hunyuan|ltx|seedance)(?:[./:_-]|$|\d)/.test(name)) return 'video';
  return 'unknown';
}
export const CreativeSettingsInput = z.object({
  enabled: z.boolean().default(false),
  connectionId: z.string().regex(/^ai_[a-z0-9_-]{8,64}$/).nullable().default(null),
  imageModel: Model.default(CREATIVE_MEDIA_DEFAULTS.imageModel),
  videoEnabled: z.boolean().default(false),
  videoModel: z.union([Model, z.literal('')]).default(CREATIVE_MEDIA_DEFAULTS.videoModel),
  allowImageUpload: z.boolean().default(false),
  projectIds: z.array(z.string().regex(/^prj_[a-z0-9_-]{8,64}$/)).max(1000).default([]),
}).strict().refine(value => !value.videoEnabled || value.videoModel.length > 0, { path: ['videoModel'], message: 'enter a supported video model before enabling compatibility video' });
/** Patch fields have no defaults: omission must preserve the saved value. */
export const CreativeSettingsPatchInput = z.object({
  enabled: z.boolean().optional(),
  connectionId: z.string().regex(/^ai_[a-z0-9_-]{8,64}$/).nullable().optional(),
  imageModel: Model.optional(),
  videoEnabled: z.boolean().optional(),
  videoModel: z.union([Model, z.literal('')]).optional(),
  allowImageUpload: z.boolean().optional(),
  projectIds: z.array(z.string().regex(/^prj_[a-z0-9_-]{8,64}$/)).max(1000).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().optional(),
}).strict();
export type CreativeSettings = z.infer<typeof CreativeSettingsInput> & { revision: number };

export function isCreativeConnection(connection: Provider): boolean {
  return connection.enabled && IMAGE_PROTOCOLS.includes(connection.protocol);
}

/** The official Videos API is retired; changing a display label cannot make it available. */
export function isOfficialOpenAIVideoConnection(connection: Provider): boolean {
  try { return new URL(connection.baseUrl).hostname.toLowerCase().replace(/\.$/, '') === 'api.openai.com'; }
  catch { return false; }
}

export function supportsCreativeVideoConnection(connection: Provider): boolean {
  return connection.enabled && ['responses', 'chat-completions'].includes(connection.protocol)
    && !isOfficialOpenAIVideoConnection(connection);
}
