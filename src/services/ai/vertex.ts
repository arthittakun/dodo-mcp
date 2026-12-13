import { DodoError } from '../../errors.js';
import type { Provider } from './contracts.js';

export const VERTEX_BASE_URL = 'https://aiplatform.googleapis.com/v1';

// Preference order for Auto. Publisher discovery can also return newer IDs.
export const VERTEX_IMAGE_MODELS = [
  'gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image',
  'gemini-3-pro-image', 'gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image',
] as const;
// Express has no publishers.models.list method and supports only a subset.
// https://docs.cloud.google.com/gemini/platform/models/start/express-mode
export const VERTEX_EXPRESS_IMAGE_MODELS = ['gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-2.5-flash-image'] as const;
// https://docs.cloud.google.com/gemini/platform/models/gemini/2-5-flash-image
const FLASH_25_IMAGE_REGIONS = new Set([
  'us-central1', 'us-east1', 'us-east4', 'us-east5', 'us-south1', 'us-west1', 'us-west4',
  'europe-central2', 'europe-north1', 'europe-southwest1', 'europe-west1', 'europe-west4', 'europe-west8',
]);

export function isVertexImageModel(id: string): boolean {
  return /^gemini-[a-z0-9_.-]+$/i.test(id) && /[-_.](?:image|nano[-_.]?banana)(?:[-_.]|$)/i.test(id)
    && !/[-_.](?:embedding|video|caption|image-to-text)(?:[-_.]|$)/i.test(id);
}

/** Exclude known incompatible locations. An unrecognized ID still needs provider verification. */
export function vertexImageModelAvailable(connection: Provider, id: string): boolean {
  const normalized = normalizeVertexModel(id).toLowerCase();
  const known = VERTEX_IMAGE_MODELS.find(model => normalized === model || normalized.startsWith(model + '-'));
  if (!known) return true;
  if (!connection.vertexAuth) return VERTEX_EXPRESS_IMAGE_MODELS.some(model => model === known);
  const location = connection.vertexLocation ?? 'global';
  if (location === 'global') return true;
  if (location === 'us' || location === 'eu') return known === 'gemini-3.1-flash-image';
  return known === 'gemini-2.5-flash-image' && FLASH_25_IMAGE_REGIONS.has(location);
}

export function vertexCatalog(connection: Provider) {
  const textModels = connection.vertexAuth
    ? connection.vertexLocation === 'global' ? ['gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.5-flash'] : ['gemini-2.5-flash']
    : ['gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  return [
    ...VERTEX_IMAGE_MODELS.filter(id => vertexImageModelAvailable(connection, id)).map(id => ({ id, mediaHint: 'image' as const })),
    ...textModels.map(id => ({ id, mediaHint: 'unknown' as const })),
  ];
}

export function vertexPublisherModelsPath(pageToken?: string): string {
  const parameters = new URLSearchParams({ pageSize: '100' });
  if (pageToken) parameters.set('pageToken', pageToken);
  return 'publishers/google/models?' + parameters.toString();
}

/** Accept only concrete model names returned under Google's publisher. */
export function vertexPublisherModelId(name: unknown): string {
  return typeof name === 'string' ? /^publishers\/google\/models\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,199})$/.exec(name)?.[1] ?? '' : '';
}

/** Construct only Google-owned endpoints from the verified project and selected location. */
export function vertexProjectEndpoint(connection: Provider): URL {
  const { vertexProjectId: project, vertexLocation: location } = connection;
  if (!project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new DodoError('INVALID_INPUT', 'invalid Vertex AI project ID');
  if (!location || location.length > 40 || !/^(?:global|us|eu|[a-z]+(?:-[a-z]+)+[0-9]+)$/.test(location)) throw new DodoError('INVALID_INPUT', 'enter a Vertex AI location such as global or us-central1');
  let host = 'aiplatform.googleapis.com';
  if (location === 'us' || location === 'eu') host = `aiplatform.${location}.rep.googleapis.com`;
  else if (location !== 'global') host = `${location}-aiplatform.googleapis.com`;
  return new URL(`https://${host}/v1/projects/${project}/locations/${location}`);
}

export function normalizeVertexModel(model: string): string {
  const id = model.replace(/^(?:publishers\/google\/)?models\//, '');
  if (!/^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(id) || id.toLowerCase() === 'auto') throw new DodoError('INVALID_INPUT', 'enter a concrete Vertex AI publisher model ID');
  return id;
}

export function vertexModelAction(model: string, action: 'generateContent' | 'streamGenerateContent' | 'countTokens'): string {
  return `publishers/google/models/${normalizeVertexModel(model)}:${action}`;
}
