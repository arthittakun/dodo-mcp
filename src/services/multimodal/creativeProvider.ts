import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { DodoError } from '../../errors.js';
import { addressClass } from '../../security/outboundAddress.js';
import type { Provider } from '../ai/contracts.js';
import { providerAuthHeaders, validateEndpoint } from '../ai/network.js';
import { normalizeVertexModel, vertexModelAction } from '../ai/vertex.js';
import { providerFailure } from './creativeDiagnostics.js';
import { assertVertexSelection, isCreativeConnection, type VertexImageSize } from './creativeSettings.js';

const MiB = 1024 * 1024;
const IMAGE_CAP = 16 * MiB;
const JSON_CAP = 24 * MiB;
// 64 MiB JPEG plus Base64 expansion and the JSON stream envelope.
const VERTEX_LARGE_JSON_CAP = 88 * MiB;
const VIDEO_CAP = 64 * MiB;
const DEADLINE_MS = 180000;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff]);
const VIDEO_ID = /^[a-zA-Z0-9_-]{1,200}$/;
const REMOVE_BACKGROUND = 'Remove only the background from this image. Preserve the main foreground subject, its colors, fine details, shape and proportions. Do not add objects, shadows or text. Return the isolated foreground on a fully transparent background.';

/** Leaves room for multipart fields or base64 expansion within transport caps. */
export const CREATIVE_EDIT_INPUT_BYTES = 16 * MiB;
export function assertCreativeEditInputBudget(images: readonly Buffer[], mask?: Buffer): void {
  const bytes = images.reduce((sum, image) => sum + image.length, mask?.length ?? 0);
  if (bytes > CREATIVE_EDIT_INPUT_BYTES) throw new DodoError('RESOURCE_LIMIT', 'combined normalized image-edit references and mask exceed 16 MiB');
}

export interface CreativeImageInput {
  model: string;
  prompt: string;
  size: string;
  imageSize?: VertexImageSize | undefined;
  quality: 'auto' | 'low' | 'medium' | 'high';
  background: 'auto' | 'opaque' | 'transparent';
}
/** A reference-conditioned edit: the first image is the canvas a mask (transparent = repaint) applies to. */
export interface CreativeEditInput extends CreativeImageInput { images: Buffer[]; mask?: Buffer | undefined }
export interface CreativeVideoInput { model: string; prompt: string; size: string; seconds: number; reference?: Buffer | undefined }
export interface CreativeVideoJob { id: string; status: 'queued' | 'in_progress' | 'completed' | 'failed'; progress: number }
export interface CreativeImageResult { bytes: Buffer; mimeType: 'image/png' | 'image/jpeg' }
interface RequestBody { bytes: Buffer; contentType: string }

export function assertVertexImageOptions(input: Pick<CreativeImageInput, 'quality' | 'background'>, masked = false): void {
  if (masked) throw new DodoError('NOT_SUPPORTED', 'Vertex AI image edits do not support masks');
  if (input.quality !== 'auto') throw new DodoError('NOT_SUPPORTED', 'Vertex AI image generation requires quality=auto');
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function multipart(fields: Record<string, string>, image?: Buffer, imageField: 'image[]' | 'input_reference' = 'image[]', files: Array<{ field: 'image[]' | 'mask'; bytes: Buffer }> = []): RequestBody {
  const boundary = `dodo-${randomBytes(24).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  const attachments = [...(image ? [{ field: imageField, bytes: image }] : []), ...files];
  attachments.forEach((file, index) => {
    const filename = file.field === 'mask' ? 'mask.png' : index === 0 ? 'input.png' : `input-${index}.png`;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`), file.bytes, Buffer.from('\r\n'));
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { bytes: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Bounded OpenAI-compatible and native Google media requests. */
export class CreativeProvider {
  constructor(private readonly connection: Provider, private readonly key: string, private readonly ports: number[]) {
    if (!isCreativeConnection(connection)) throw new DodoError('NOT_SUPPORTED', 'creative media requires an enabled OpenAI-compatible, Gemini or Vertex AI image connection');
    validateEndpoint(connection, ports);
    if (!key) throw new DodoError('AUTH_REQUIRED', 'configure an API key for creative media first');
    if (key.length > 4096 || /[\x00-\x20\x7f]/.test(key)) throw new DodoError('INVALID_INPUT', 'invalid creative media credential');
  }

  private async request(suffix: string, body: RequestBody | undefined, cap: number, signal?: AbortSignal, beforeSend?: () => void): Promise<Buffer> {
    const base = validateEndpoint(this.connection, this.ports);
    const host = base.hostname.replace(/^\[|\]$/g, '');
    const deadline = AbortSignal.timeout(suffix.endsWith(':streamGenerateContent') ? 360_000 : DEADLINE_MS);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const beforeFailure = () => new DodoError('CANCELED', 'creative media request canceled before sending', { detail: { phase: 'before_send', outcome: 'not_sent', retryable: false } });
    if (active.aborted) throw beforeFailure();
    const addresses: Array<{ address: string; family: number }> = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await new Promise((resolve, reject) => {
      const abort = () => reject(beforeFailure());
      active.addEventListener('abort', abort, { once: true });
      void dns.lookup(host, { all: true }).then(resolve, () => reject(new DodoError('NOT_SUPPORTED', 'creative media hostname could not be resolved'))).finally(() => active.removeEventListener('abort', abort));
    });
    if (!addresses.length) throw new DodoError('NOT_SUPPORTED', 'creative media hostname has no address');
    for (const { address } of addresses) {
      const kind = addressClass(address);
      if (kind === 'denied' || (kind === 'private' && !this.connection.allowPrivateNetwork) || (kind === 'public' && base.protocol === 'http:')) throw new DodoError('FORBIDDEN', 'creative media address is not allowed by endpoint policy');
    }
    const chosen = addresses.find(entry => entry.family === 4) ?? addresses[0]!;
    const url = new URL(`${base.toString().replace(/\/$/, '')}/${suffix}`);
    const protocol = this.connection.protocol;
    const uploadCap = protocol === 'gemini' || protocol === 'vertex' ? JSON_CAP : IMAGE_CAP + MiB;
    if ((body?.bytes.length ?? 0) > uploadCap) throw new DodoError('RESOURCE_LIMIT', 'creative media request exceeds its upload budget');
    if (active.aborted) throw beforeFailure();
    beforeSend?.();
    return new Promise((resolve, reject) => {
      let request: http.ClientRequest | undefined;
      const failed = () => {
        const sent = Boolean(request?.writableFinished || (request?.socket?.bytesWritten ?? 0) > 0);
        reject(new DodoError(sent ? 'CONFLICT' : active.aborted ? 'CANCELED' : 'REQUEST_NOT_SENT', sent ? 'creative media connection ended after submission; outcome is unknown and was not retried' : 'creative media connection failed before sending the request', { detail: { phase: sent ? 'request_sent' : 'before_send', outcome: sent ? 'unknown' : 'not_sent', retryable: !sent } }));
      };
      try {
        request = (url.protocol === 'https:' ? https : http).request(url, {
          method: body ? 'POST' : 'GET', agent: false, signal: active,
          headers: {
            ...providerAuthHeaders(this.connection, this.key),
            ...(protocol === 'gemini' ? { 'api-revision': '2026-05-20' } : {}),
            accept: suffix.endsWith('/content') ? 'video/mp4' : 'application/json',
            'accept-encoding': 'identity',
            ...(body ? { 'content-type': body.contentType, 'content-length': String(body.bytes.length) } : {}),
          },
          lookup: (_hostname, options, callback) => {
            if (typeof options === 'object' && options.all) callback(null, [chosen]);
            else callback(null, chosen.address, chosen.family);
          },
        }, response => {
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.destroy(); reject(new DodoError('FORBIDDEN', 'creative media redirects are refused; credentials were not forwarded')); return;
          }
          if (status < 200 || status >= 300) {
            const chunks: Buffer[] = []; let size = 0, done = false;
            const finish = () => {
              if (done) return;
              done = true;
              // Google may include project and service account identifiers in permission errors.
              const body = this.connection.vertexAuth ? Buffer.alloc(0) : Buffer.concat(chunks);
              reject(providerFailure(status, body, response.headers, [this.key, this.connection.baseUrl, host]));
            };
            response.on('data', (chunk: Buffer) => { const remaining = 16384 - size; if (remaining > 0) { chunks.push(chunk.subarray(0, remaining)); size += Math.min(remaining, chunk.length); } if (chunk.length > remaining) { finish(); response.destroy(); } });
            response.on('end', finish); response.on('aborted', finish); response.on('error', finish); response.on('close', finish); return;
          }
          if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
            request?.destroy(); reject(new DodoError('NOT_SUPPORTED', 'compressed creative media responses are not supported')); return;
          }
          const declared = Number(response.headers['content-length']);
          if (Number.isFinite(declared) && declared > cap) {
            request?.destroy(); reject(new DodoError('RESOURCE_LIMIT', 'creative media response exceeds its size budget')); return;
          }
          const chunks: Buffer[] = []; let bytes = 0;
          response.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > cap) { request?.destroy(); reject(new DodoError('RESOURCE_LIMIT', 'creative media response exceeds its size budget')); }
            else chunks.push(chunk);
          });
          response.on('error', failed); response.on('aborted', failed);
          response.on('end', () => resolve(Buffer.concat(chunks)));
        });
      } catch { failed(); return; }
      request.on('error', failed);
      request.end(body?.bytes);
    });
  }

  private parseJson(bytes: Buffer): unknown {
    const text = bytes.toString('utf8');
    if (text.includes(this.key)) throw new DodoError('FORBIDDEN', 'creative media response echoed a credential and was discarded');
    let value: unknown;
    try { value = JSON.parse(text) as unknown; } catch { throw new DodoError('NOT_SUPPORTED', 'creative media returned an unsupported JSON response'); }
    if (JSON.stringify(value).includes(this.key)) throw new DodoError('FORBIDDEN', 'creative media response echoed a credential and was discarded');
    return value;
  }

  private json(bytes: Buffer): Record<string, unknown> {
    const value = this.parseJson(bytes);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DodoError('NOT_SUPPORTED', 'creative media returned an unsupported JSON response');
    return value as Record<string, unknown>;
  }

  private image(bytes: Buffer): CreativeImageResult {
    const response = this.json(bytes);
    const item = Array.isArray(response.data) && response.data.length === 1 ? response.data[0] as { b64_json?: unknown } : undefined;
    if (!item || typeof item.b64_json !== 'string') throw new DodoError('NOT_SUPPORTED', 'creative media must return one base64 PNG image; remote image URLs are not downloaded');
    return this.png(item.b64_json);
  }

  private decodeImage(encoded: string, cap = IMAGE_CAP): Buffer {
    if (encoded.length > Math.ceil(cap / 3) * 4) throw new DodoError('RESOURCE_LIMIT', `generated image exceeds ${cap / MiB} MiB`);
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length > cap) throw new DodoError('RESOURCE_LIMIT', `generated image exceeds ${cap / MiB} MiB`);
    if (decoded.toString('base64') !== encoded) throw new DodoError('NOT_SUPPORTED', 'creative media did not return a valid base64 image');
    return decoded;
  }

  private png(encoded: string, cap = IMAGE_CAP): CreativeImageResult {
    const decoded = this.decodeImage(encoded, cap);
    if (!decoded.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new DodoError('NOT_SUPPORTED', 'creative media did not return a supported PNG image');
    return { bytes: decoded, mimeType: 'image/png' };
  }

  private geminiImage(bytes: Buffer): CreativeImageResult {
    const response = this.json(bytes);
    if (response.status !== undefined && response.status !== 'completed') throw new DodoError('NOT_SUPPORTED', 'Gemini image generation did not complete; request was not retried');
    let images: Record<string, unknown>[];
    if (Array.isArray(response.steps)) {
      images = response.steps.flatMap(step => {
        const value = record(step);
        return value.type === 'model_output' && Array.isArray(value.content) ? value.content.map(record).filter(item => item.type === 'image') : [];
      });
    } else if (response.output_image !== undefined) images = [record(response.output_image)];
    else images = Array.isArray(response.outputs) ? response.outputs.map(record).filter(item => item.type === 'image') : [];
    if (images.length !== 1 || typeof images[0]!.data !== 'string' || (images[0]!.mime_type !== undefined && images[0]!.mime_type !== 'image/png')) throw new DodoError('NOT_SUPPORTED', 'Gemini must return one inline base64 PNG image; remote image URLs are not downloaded');
    return this.png(images[0]!.data as string);
  }

  /** Current native contract: https://aistudio.google.com/docs/image-generation.
   * API revision and stateless mode are explicit; no provider URL is taken from a response.
   */
  private async geminiRequest(model: string, input: string | Array<Record<string, string>>, format: Record<string, string>, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeImageResult> {
    const bytes = Buffer.from(JSON.stringify({ model, input, store: false, stream: false, response_format: { type: 'image', mime_type: 'image/png', ...format } }));
    return this.geminiImage(await this.request('interactions', { bytes, contentType: 'application/json' }, JSON_CAP, signal, beforeSend));
  }

  private async vertexRequest(input: CreativeImageInput, images: readonly Buffer[], signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeImageResult> {
    const model = normalizeVertexModel(input.model), imageSize = input.imageSize ?? '1K';
    assertVertexSelection(this.connection, model, imageSize, input.background === 'transparent');
    const large = imageSize === '4K' || imageSize === '8K';
    const suffix = vertexModelAction(model, large ? 'streamGenerateContent' : 'generateContent');
    const aspectRatio = input.size === '1536x1024' ? '3:2' : input.size === '1024x1536' ? '2:3' : input.size === '1024x1024' ? '1:1' : undefined;
    const prompt = input.background === 'opaque' ? `${input.prompt}\nUse a fully opaque background.` : input.prompt;
    const parts = [{ text: prompt }, ...images.map(image => ({ inlineData: { mimeType: 'image/png', data: image.toString('base64') } }))];
    const imageConfig = {
      ...(model === 'gemini-2.5-flash-image' ? {} : { imageSize }),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(input.background === 'transparent' ? { background: 'TRANSPARENT', imageOutputOptions: { mimeType: 'image/png' } } : {}),
      ...(large ? { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 94 } } : {}),
    };
    const bytes = Buffer.from(JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseModalities: input.background === 'transparent' ? ['IMAGE'] : ['TEXT', 'IMAGE'], imageConfig },
    }));
    const response = this.parseJson(await this.request(suffix, { bytes, contentType: 'application/json' }, large || imageSize === '2K' || input.background === 'transparent' ? VERTEX_LARGE_JSON_CAP : JSON_CAP, signal, beforeSend));
    // The REST streaming endpoint returns a JSON array. The final STOP may arrive
    // separately from the image. Never return a partial image or a thought.
    const chunks = large && Array.isArray(response) ? response : [response];
    const incomplete = () => new DodoError('NOT_SUPPORTED', 'Vertex AI image generation did not complete with usable content');
    if (chunks.length > 1024) throw incomplete();
    let image: Record<string, unknown> | undefined, complete = false;
    for (const chunk of chunks) {
      const item = record(chunk);
      if (item.error || item.promptFeedback && record(item.promptFeedback).blockReason) throw incomplete();
      if (!item.candidates && large && item.usageMetadata) continue;
      if (!Array.isArray(item.candidates) || item.candidates.length !== 1 || complete) throw incomplete();
      const candidate = record(item.candidates[0]);
      if ((candidate.index !== undefined && candidate.index !== 0) || (candidate.finishReason && candidate.finishReason !== 'STOP')) throw incomplete();
      const output = record(candidate.content).parts;
      if (Array.isArray(output)) {
        for (const part of output.map(record)) {
          if (part.thought === true || part.inlineData === undefined) continue;
          if (image) throw incomplete();
          image = record(part.inlineData);
        }
      }
      complete = candidate.finishReason === 'STOP';
    }
    if (!complete) throw incomplete();
    if (typeof image?.data !== 'string') throw new DodoError('NOT_SUPPORTED', 'Vertex AI must return one inline image');
    const cap = large ? 64 * MiB : input.background === 'transparent' ? 32 * MiB : IMAGE_CAP;
    if (image.mimeType === 'image/png') return this.png(image.data, cap);
    if (image.mimeType === 'image/jpeg') {
      const decoded = this.decodeImage(image.data, cap);
      if (decoded.subarray(0, JPEG_HEADER.length).equals(JPEG_HEADER)) return { bytes: decoded, mimeType: 'image/jpeg' };
    }
    throw new DodoError('NOT_SUPPORTED', 'Vertex AI did not return a supported PNG or JPEG image');
  }

  private validateModel(model: string): void {
    if (typeof model !== 'string' || !model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) throw new DodoError('INVALID_INPUT', 'invalid creative media model ID');
    if (model.toLowerCase() === 'auto') throw new DodoError('INVALID_INPUT', 'Auto must be resolved through model discovery before creating media');
  }
  private validatePrompt(prompt: string): void {
    if (!prompt.trim() || prompt.length > 16000) throw new DodoError('INVALID_INPUT', 'creative media prompt must contain 1-16000 characters');
  }

  /** Official OpenAI video endpoints retired on 2026-09-24. The wire format
   * remains available only for owner-configured compatibility providers.
   */
  private requireVideoCompatibility(): void {
    if (this.connection.protocol === 'gemini') throw new DodoError('NOT_SUPPORTED', 'Gemini image connections do not implement OpenAI-compatible video operations');
    if (this.connection.protocol === 'vertex') throw new DodoError('NOT_SUPPORTED', 'DODO does not support video on this Vertex AI connection');
    const hostname = new URL(this.connection.baseUrl).hostname.toLowerCase().replace(/\.+$/, '');
    if (hostname === 'api.openai.com') throw new DodoError('NOT_SUPPORTED', 'OpenAI Videos API retired on 2026-09-24; configure a compatible video provider before using video operations');
  }

  async generateImage(input: CreativeImageInput, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeImageResult> {
    this.validateModel(input.model); this.validatePrompt(input.prompt);
    if (!['auto', '1024x1024', '1536x1024', '1024x1536'].includes(input.size) || !['auto', 'low', 'medium', 'high'].includes(input.quality) || !['auto', 'opaque', 'transparent'].includes(input.background)) throw new DodoError('INVALID_INPUT', 'invalid creative image options');
    if (this.connection.protocol === 'vertex') {
      assertVertexImageOptions(input);
      return this.vertexRequest(input, [], signal, beforeSend);
    }
    if (this.connection.protocol === 'gemini') {
      if (input.quality !== 'auto') throw new DodoError('NOT_SUPPORTED', 'Gemini native image generation supports quality=auto; OpenAI quality levels are not silently translated');
      const background = input.background === 'transparent' ? '\nReturn the image on a fully transparent background.' : input.background === 'opaque' ? '\nUse a fully opaque background.' : '';
      const aspectRatio = input.size === '1536x1024' ? '3:2' : input.size === '1024x1536' ? '2:3' : input.size === '1024x1024' ? '1:1' : undefined;
      return this.geminiRequest(input.model, input.prompt + background, { image_size: '1K', ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}) }, signal, beforeSend);
    }
    const body = Buffer.from(JSON.stringify({ ...input, n: 1, output_format: 'png' }));
    return this.image(await this.request('images/generations', { bytes: body, contentType: 'application/json' }, JSON_CAP, signal, beforeSend));
  }

  async removeBackground(input: { model: string; image: Buffer }, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeImageResult> {
    this.validateModel(input.model);
    if (this.connection.protocol === 'vertex') throw new DodoError('NOT_SUPPORTED', 'Vertex AI image models do not support background removal');
    if (input.image.length > IMAGE_CAP) throw new DodoError('RESOURCE_LIMIT', 'background removal image exceeds 16 MiB');
    if (!input.image.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new DodoError('INVALID_INPUT', 'background removal input must be a PNG image');
    if (this.connection.protocol === 'gemini') return this.geminiRequest(input.model, [{ type: 'text', text: REMOVE_BACKGROUND }, { type: 'image', mime_type: 'image/png', data: input.image.toString('base64') }], {}, signal, beforeSend);
    const body = multipart({ model: input.model, prompt: REMOVE_BACKGROUND, n: '1', background: 'transparent', output_format: 'png', size: 'auto' }, input.image);
    return this.image(await this.request('images/edits', body, JSON_CAP, signal, beforeSend));
  }

  /** Draw from 1-4 reference images, optionally repainting only the mask's transparent area. */
  async editImage(input: CreativeEditInput, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeImageResult> {
    this.validateModel(input.model); this.validatePrompt(input.prompt);
    if (!Array.isArray(input.images) || input.images.length < 1 || input.images.length > 4) throw new DodoError('INVALID_INPUT', 'image edits take 1-4 reference images');
    assertCreativeEditInputBudget(input.images, input.mask);
    for (const image of [...input.images, ...(input.mask ? [input.mask] : [])]) {
      if (image.length > IMAGE_CAP) throw new DodoError('RESOURCE_LIMIT', 'an image edit input exceeds 16 MiB');
      if (!image.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new DodoError('INVALID_INPUT', 'image edit inputs must be normalized PNG images');
    }
    if (!['auto', '1024x1024', '1536x1024', '1024x1536'].includes(input.size) || !['auto', 'low', 'medium', 'high'].includes(input.quality) || !['auto', 'opaque', 'transparent'].includes(input.background)) throw new DodoError('INVALID_INPUT', 'invalid creative image options');
    if (this.connection.protocol === 'vertex') {
      assertVertexImageOptions(input, Boolean(input.mask));
      return this.vertexRequest(input, input.images, signal, beforeSend);
    }
    if (this.connection.protocol === 'gemini') {
      if (input.mask) throw new DodoError('NOT_SUPPORTED', 'masked edits need an OpenAI-compatible Images connection; Gemini Interactions has no edit mask');
      if (input.quality !== 'auto') throw new DodoError('NOT_SUPPORTED', 'Gemini native image generation supports quality=auto; OpenAI quality levels are not silently translated');
      const background = input.background === 'transparent' ? '\nReturn the image on a fully transparent background.' : input.background === 'opaque' ? '\nUse a fully opaque background.' : '';
      const aspectRatio = input.size === '1536x1024' ? '3:2' : input.size === '1024x1536' ? '2:3' : input.size === '1024x1024' ? '1:1' : undefined;
      return this.geminiRequest(input.model, [{ type: 'text', text: input.prompt + background }, ...input.images.map(image => ({ type: 'image', mime_type: 'image/png', data: image.toString('base64') }))], { image_size: '1K', ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}) }, signal, beforeSend);
    }
    const fields = { model: input.model, prompt: input.prompt, n: '1', size: input.size, quality: input.quality, output_format: 'png', ...(input.background !== 'auto' ? { background: input.background } : {}) };
    const files = [...input.images.map(bytes => ({ field: 'image[]' as const, bytes })), ...(input.mask ? [{ field: 'mask' as const, bytes: input.mask }] : [])];
    return this.image(await this.request('images/edits', multipart(fields, undefined, 'image[]', files), JSON_CAP, signal, beforeSend));
  }

  private job(bytes: Buffer): CreativeVideoJob {
    const data = this.json(bytes);
    if (typeof data.id !== 'string' || !VIDEO_ID.test(data.id) || !['queued', 'in_progress', 'completed', 'failed'].includes(String(data.status))) throw new DodoError('NOT_SUPPORTED', 'creative media returned an unsupported video job');
    const progress = typeof data.progress === 'number' && Number.isFinite(data.progress) ? Math.min(100, Math.max(0, data.progress)) : data.status === 'completed' ? 100 : 0;
    return { id: data.id, status: data.status as CreativeVideoJob['status'], progress };
  }

  async createVideo(input: CreativeVideoInput, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeVideoJob> {
    this.requireVideoCompatibility();
    this.validateModel(input.model); this.validatePrompt(input.prompt);
    if (!['720x1280', '1280x720', '1024x1792', '1792x1024', '1920x1080', '1080x1920'].includes(input.size) || ![4, 8, 12, 16, 20].includes(input.seconds)) throw new DodoError('INVALID_INPUT', 'invalid creative video size or duration');
    if (input.reference !== undefined) {
      if (input.reference.length > IMAGE_CAP) throw new DodoError('RESOURCE_LIMIT', 'video reference image exceeds 16 MiB');
      if (!input.reference.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new DodoError('INVALID_INPUT', 'video reference must be a normalized PNG image');
    }
    const body = multipart({ model: input.model, prompt: input.prompt, size: input.size, seconds: String(input.seconds) }, input.reference, 'input_reference');
    return this.job(await this.request('videos', body, MiB, signal, beforeSend));
  }

  async editVideo(input: { id: string; prompt: string }, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeVideoJob> {
    this.requireVideoCompatibility();
    if (!VIDEO_ID.test(input.id)) throw new DodoError('INVALID_INPUT', 'invalid creative video job ID');
    this.validatePrompt(input.prompt);
    const bytes = Buffer.from(JSON.stringify({ video: { id: input.id }, prompt: input.prompt }));
    return this.job(await this.request('videos/edits', { bytes, contentType: 'application/json' }, MiB, signal, beforeSend));
  }

  async extendVideo(input: { id: string; prompt: string; seconds: number }, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeVideoJob> {
    this.requireVideoCompatibility();
    if (!VIDEO_ID.test(input.id)) throw new DodoError('INVALID_INPUT', 'invalid creative video job ID');
    this.validatePrompt(input.prompt);
    if (![4, 8, 12, 16, 20].includes(input.seconds)) throw new DodoError('INVALID_INPUT', 'invalid creative video extension duration');
    const bytes = Buffer.from(JSON.stringify({ video: { id: input.id }, prompt: input.prompt, seconds: String(input.seconds) }));
    return this.job(await this.request('videos/extensions', { bytes, contentType: 'application/json' }, MiB, signal, beforeSend));
  }

  async videoStatus(id: string, signal?: AbortSignal, beforeSend?: () => void): Promise<CreativeVideoJob> {
    this.requireVideoCompatibility();
    if (!VIDEO_ID.test(id)) throw new DodoError('INVALID_INPUT', 'invalid creative video job ID');
    const result = this.job(await this.request(`videos/${id}`, undefined, MiB, signal, beforeSend));
    if (result.id !== id) throw new DodoError('NOT_SUPPORTED', 'creative media returned a different video job');
    return result;
  }

  async videoContent(id: string, signal?: AbortSignal, beforeSend?: () => void): Promise<Buffer> {
    this.requireVideoCompatibility();
    if (!VIDEO_ID.test(id)) throw new DodoError('INVALID_INPUT', 'invalid creative video job ID');
    const bytes = await this.request(`videos/${id}/content`, undefined, VIDEO_CAP, signal, beforeSend);
    if (bytes.length < 12 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') throw new DodoError('NOT_SUPPORTED', 'creative media did not return an MP4 video');
    return bytes;
  }
}
