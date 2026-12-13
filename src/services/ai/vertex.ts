import { DodoError } from '../../errors.js';
import type { Provider } from './contracts.js';

export const VERTEX_BASE_URL = 'https://aiplatform.googleapis.com/v1';

// Suggestions are independent of project permissions and availability in a given location.
export const VERTEX_IMAGE_MODELS = ['gemini-3.1-flash-image', 'gemini-3-pro-image'] as const;
export function vertexCatalog(connection: Provider) {
  const textModels = ['gemini-3-flash-preview', 'gemini-3.1-pro-preview', connection.vertexAuth ? 'gemini-3.5-flash' : 'gemini-2.5-flash'];
  return [
    ...VERTEX_IMAGE_MODELS.map(id => ({ id, mediaHint: 'image' as const })),
    ...textModels.map(id => ({ id, mediaHint: 'unknown' as const })),
  ];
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

export function vertexModelAction(model: string, action: 'generateContent' | 'countTokens'): string {
  return `publishers/google/models/${normalizeVertexModel(model)}:${action}`;
}
