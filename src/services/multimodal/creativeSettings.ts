import { z } from 'zod';
import type { Provider } from '../ai/contracts.js';
import { VERTEX_BASE_URL, VERTEX_IMAGE_MODELS, isVertexImageModel, vertexImageModelAvailable } from '../ai/vertex.js';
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

export const VertexImageSize = z.enum(['1K', '2K', '4K', '8K']);
export type VertexImageSize = z.infer<typeof VertexImageSize>;
const NANO_BANANA_3 = 'gemini-nano-banana-3';
const fixedResolution = ['gemini-2.5-flash-image', 'gemini-3.1-flash-lite-image'];

function supportsVertexSize(id: string, size: VertexImageSize): boolean {
  if (size === '1K') return true;
  if (size === '8K') return id === NANO_BANANA_3;
  return !fixedResolution.some(name => id.toLowerCase() === name || id.toLowerCase().startsWith(name + '-'));
}

/** Reject known unsupported combinations before reserving a paid job. */
export function assertVertexSelection(connection: Provider, model: string, size: VertexImageSize, transparent = false): void {
  if (!VertexImageSize.safeParse(size).success) throw new DodoError('INVALID_INPUT', 'choose imageSize 1K, 2K, 4K or 8K');
  if (size === '8K' && (!connection.vertexAuth || connection.vertexLocation !== 'global' || (model !== 'auto' && model !== NANO_BANANA_3))) {
    throw new DodoError('NOT_SUPPORTED', '8K requires gemini-nano-banana-3 with a Vertex service account in global');
  }
  if (model === 'auto') return;
  if (transparent && (model !== NANO_BANANA_3 || size === '4K' || size === '8K')) {
    throw new DodoError('NOT_SUPPORTED', 'transparent Vertex PNGs require gemini-nano-banana-3 at 1K or 2K');
  }
  if (!supportsVertexSize(model, size)) throw new DodoError('NOT_SUPPORTED', 'this Vertex image model supports only 1K output');
  if (!vertexImageModelAvailable(connection, model)) throw new DodoError('NOT_SUPPORTED', 'this image model is unavailable for the selected Vertex authentication or location');
}

/** Pick one recognized image model from discovery, without retrying paid requests. */
export function resolveAutoImageModel(protocol: Provider['protocol'], ids: readonly string[], imageSize: VertexImageSize = '1K'): string {
  if (!IMAGE_PROTOCOLS.includes(protocol)) throw new DodoError('NOT_SUPPORTED', 'Auto image selection requires a supported image protocol; select an image connection first');
  const preferences: readonly string[] = protocol === 'vertex' ? VERTEX_IMAGE_MODELS : protocol === 'gemini' ? GEMINI_IMAGE_MODELS : COMPATIBLE_IMAGE_MODELS;
  const nativeGoogle = protocol === 'gemini' || protocol === 'vertex';
  const candidates = [...new Set(ids.map(id => nativeGoogle ? id.replace(/^models\//, '') : id))]
    .filter(id => /^[a-zA-Z0-9_./:-]{1,200}$/.test(id)).sort();
  let selected: string | undefined, selectedRank = Number.POSITIVE_INFINITY;
  for (const id of candidates) {
    const canonical = nativeGoogle ? id.toLowerCase() : id.toLowerCase().replace(/^(?:openai|google)\//, '');
    if (protocol === 'vertex' && !supportsVertexSize(canonical, imageSize)) continue;
    let rank = preferences.indexOf(canonical);
    // A newly advertised Gemini image model can be used even before a catalog update.
    if (rank < 0 && protocol === 'vertex' && isVertexImageModel(canonical)) rank = preferences.length;
    if (rank >= 0 && rank < selectedRank) { selected = id; selectedRank = rank; }
  }
  if (selected === undefined && protocol === 'vertex') throw new DodoError('NOT_SUPPORTED', `Auto could not find a Vertex image model for ${imageSize}. Change the resolution or choose a supported Model ID manually`);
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
  imageSize: VertexImageSize.default('1K'),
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
  imageSize: VertexImageSize.optional(),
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
