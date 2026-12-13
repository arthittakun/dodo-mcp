import { createPrivateKey, sign } from 'node:crypto';
import { z } from 'zod';
import { DodoError } from '../../errors.js';
import { sha256Bytes } from '../../util/hash.js';

const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const PREFIX = 'vertex-sa-v1.';
const MAX_BYTES = 32 * 1024;
const MAX_CREDENTIAL = 4096;
const SigningFields = z.object({
  project_id: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  client_email: z.string().max(254).regex(/^[a-z0-9._+-]+@(?:[a-z0-9-]+\.)+gserviceaccount\.com$/),
  private_key_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  private_key: z.string().max(8192),
});
const Upload = SigningFields.extend({
  type: z.literal('service_account'),
  token_uri: z.literal(OAUTH_URL),
  universe_domain: z.literal('googleapis.com').optional(),
});

function signingKey(pem: string) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
  return key;
}

export function isVertexCredential(value: string): boolean {
  return value.startsWith(PREFIX);
}

/** Only the dedicated credential store receives this reversible single-line representation. */
export function parseVertexServiceAccount(raw: string): { projectId: string; credential: string } {
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new DodoError('FILE_TOO_LARGE', 'Vertex service account JSON exceeds 32 KiB');
  try {
    const upload = Upload.parse(JSON.parse(raw.replace(/^\uFEFF/, '')));
    const fields = SigningFields.parse(upload);
    fields.private_key = signingKey(fields.private_key).export({ type: 'pkcs8', format: 'pem' }).toString();
    const credential = PREFIX + Buffer.from(JSON.stringify(fields)).toString('base64url');
    if (credential.length > MAX_CREDENTIAL) throw new Error();
    return { projectId: fields.project_id, credential };
  } catch {
    // JSON, schema and crypto diagnostics may include parts of the uploaded file.
    throw new DodoError('INVALID_INPUT', 'upload a valid Google Cloud service account JSON with an RSA signing key');
  }
}

function assertion(projectId: string, credential: string): string {
  try {
    if (!isVertexCredential(credential) || credential.length > MAX_CREDENTIAL) throw new Error();
    const encoded = credential.slice(PREFIX.length);
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) throw new Error();
    const account = SigningFields.parse(JSON.parse(bytes.toString('utf8')));
    if (account.project_id !== projectId) throw new Error();
    const iat = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: account.private_key_id };
    const claims = { iss: account.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: OAUTH_URL, iat, exp: iat + 600 };
    const payload = [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), signingKey(account.private_key)).toString('base64url');
  } catch {
    throw new DodoError('AUTH_REQUIRED', 're-upload the service account JSON for this Vertex AI project');
  }
}

const OAuthResponse = z.object({
  access_token: z.string().min(1).max(4096).regex(/^[A-Za-z0-9._~+/-]+=*$/),
  expires_in: z.number().int().positive().max(86400),
  token_type: z.string().regex(/^Bearer$/i),
});
interface AccessToken { token: string; expiresAt: number }

async function exchange(jwt: string): Promise<AccessToken> {
  const start = Date.now();
  const signal = AbortSignal.timeout(12000);
  try {
    const response = await fetch(OAUTH_URL, {
      method: 'POST', redirect: 'error', signal,
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error();
      parts.push(chunk);
    }
    const data = OAuthResponse.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
    const expiresAt = start + data.expires_in * 1000;
    if (expiresAt <= Date.now() || isVertexCredential(data.access_token) || data.access_token === jwt) throw new Error();
    return { token: data.access_token, expiresAt };
  } catch {
    if (signal.aborted) throw new DodoError('TIMEOUT', 'Google OAuth token request timed out');
    throw new DodoError('AUTH_REQUIRED', 'Google OAuth could not issue a Vertex AI access token; check the service account key and system clock');
  }
}

interface TokenEntry {
  projectId: string;
  fingerprint: string;
  current?: AccessToken;
  pending?: Promise<string>;
}

/** Tokens are local to one installation. Rotation detaches any in-flight exchange. */
export class VertexAccessTokens {
  private readonly entries = new Map<string, TokenEntry>();

  async get(id: string, projectId: string, credential: string): Promise<string> {
    const fingerprint = sha256Bytes(credential);
    let entry = this.entries.get(id);
    if (!entry || entry.projectId !== projectId || entry.fingerprint !== fingerprint) {
      entry = { projectId, fingerprint };
      this.entries.set(id, entry);
    }
    if (entry.current && entry.current.expiresAt > Date.now() + 60000) return entry.current.token;
    entry.pending ??= this.refresh(id, entry, assertion(projectId, credential));
    return entry.pending;
  }

  private async refresh(id: string, entry: TokenEntry, jwt: string): Promise<string> {
    try {
      const current = await exchange(jwt);
      if (this.entries.get(id) !== entry) throw new DodoError('AUTH_REQUIRED', 'Vertex AI credentials changed during authentication');
      entry.current = current;
      return current.token;
    } finally { delete entry.pending; }
  }

  matches(id: string, projectId: string, fingerprint: string, token: string): boolean {
    const entry = this.entries.get(id);
    return entry?.projectId === projectId && entry.fingerprint === fingerprint
      && entry.current?.token === token && entry.current.expiresAt > Date.now();
  }

  invalidate(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }
}
