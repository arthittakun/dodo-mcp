import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isVertexCredential, parseVertexServiceAccount, VertexAccessTokens } from '../../src/services/ai/vertexServiceAccount.js';
import { validateCredential } from '../../src/services/ai/envCredentials.js';
import { sha256Bytes } from '../../src/util/hash.js';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const fixture = {
  type: 'service_account',
  project_id: 'fixture-project',
  client_email: 'signer@fixture-project.iam.gserviceaccount.com',
  private_key_id: 'fixture-key-id',
  private_key: key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth2.googleapis.com/token',
  universe_domain: 'googleapis.com',
};
const { projectId, credential } = parseVertexServiceAccount(JSON.stringify(fixture));
const fingerprint = sha256Bytes(credential);
const id = 'ai_vertexfixture';

function oauthResponse(token: string): Response {
  return Response.json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
}

describe('Vertex AI service account signing and token lifecycle', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('accepts UTF-8 BOM, strips unrelated fields and produces one private store value', () => {
    const parsed = parseVertexServiceAccount('\uFEFF' + JSON.stringify({ ...fixture, extra: 'ignore' }, null, 2));
    expect(parsed.projectId).toBe(fixture.project_id);
    expect(sha256Bytes(parsed.credential)).toBe(fingerprint);
    expect(isVertexCredential(parsed.credential)).toBe(true);
    expect(() => validateCredential(parsed.credential)).not.toThrow();
  });

  it('rejects malformed files, unsafe destinations and invalid keys without reflecting upload text', () => {
    const invalid = [
      { type: 'authorized_user' }, { token_uri: 'https://oauth2.googleapis.com.example/token' },
      { universe_domain: 'example.com' }, { client_email: 'signer@example.com' },
      { private_key: 'synthetic-private-key' }, { project_id: '../project' },
      { private_key: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) },
    ];
    for (const replacement of invalid) {
      expect(() => parseVertexServiceAccount(JSON.stringify({ ...fixture, ...replacement })))
        .toThrow(/^upload a valid Google Cloud service account JSON with an RSA signing key$/);
    }
    expect(() => parseVertexServiceAccount('{')).toThrow(/service account JSON/);
    expect(() => parseVertexServiceAccount(' '.repeat(32769))).toThrow(/32 KiB/);
  });

  it('sends a signed short-lived JWT to the fixed Google endpoint and renews an expiring token once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(oauthResponse('first')).mockResolvedValueOnce(oauthResponse('second'));
    vi.stubGlobal('fetch', fetcher);
    const tokens = new VertexAccessTokens();
    const get = () => tokens.get(id, projectId, credential);
    expect(await Promise.all([get(), get()])).toEqual(['first', 'first']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [target, init] = fetcher.mock.calls[0]!;
    expect(target).toBe(fixture.token_uri);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    const form = init?.body as URLSearchParams;
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: fixture.private_key_id });
    const iat = Math.floor(now / 1000);
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({
      iss: fixture.client_email, aud: fixture.token_uri, scope: 'https://www.googleapis.com/auth/cloud-platform', iat, exp: iat + 600,
    });
    expect(verify('RSA-SHA256', Buffer.from(header + '.' + claims), key.publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
    expect(tokens.matches(id, projectId, fingerprint, 'first')).toBe(true);
    expect(tokens.matches(id, projectId, 'wrong', 'first')).toBe(false);
    vi.setSystemTime(now + 3500000);
    expect(await get()).toBe('first');
    vi.setSystemTime(now + 3550000);
    expect(await Promise.all([get(), get()])).toEqual(['second', 'second']);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(tokens.matches(id, projectId, fingerprint, 'first')).toBe(false);
    expect(tokens.matches(id, projectId, fingerprint, 'second')).toBe(true);
    vi.setSystemTime(now + 7200000);
    expect(tokens.matches(id, projectId, fingerprint, 'second')).toBe(false);
  });

  it('rejects project substitution and invalidation during refresh, and binds rotation to the new key', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(oauthResponse('pending')).mockResolvedValueOnce(oauthResponse('valid')).mockResolvedValueOnce(oauthResponse('rotated'));
    vi.stubGlobal('fetch', fetcher);
    const tokens = new VertexAccessTokens();
    await expect(tokens.get(id, 'other-project', credential)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(tokens.get(id, projectId, 'not-a-credential')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetcher).not.toHaveBeenCalled();
    const pending = tokens.get(id, projectId, credential);
    tokens.invalidate(id);
    await expect(pending).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await tokens.get(id, projectId, credential)).toBe('valid');
    const rotated = parseVertexServiceAccount(JSON.stringify({ ...fixture, private_key_id: 'next-key' }));
    expect(await tokens.get(id, projectId, rotated.credential)).toBe('rotated');
    expect(tokens.matches(id, projectId, fingerprint, 'valid')).toBe(false);
    expect(tokens.matches(id, projectId, sha256Bytes(rotated.credential), 'rotated')).toBe(true);
    tokens.clear();
    expect(tokens.matches(id, projectId, sha256Bytes(rotated.credential), 'rotated')).toBe(false);
  });

  it('bounds the exchange, suppresses upstream errors and allows a later retry', async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);
    const tokens = new VertexAccessTokens();
    const get = () => tokens.get(id, projectId, credential);
    const failures = [
      new Response('upstream-sensitive-text', { status: 400 }),
      new Response('upstream-sensitive-text'),
      new Response(' '.repeat(32768) + JSON.stringify({ access_token: 'oversize', token_type: 'Bearer', expires_in: 3600 })),
      oauthResponse('bad\r\ntoken'), oauthResponse('x'.repeat(4097)),
      Response.json({ access_token: 'rejected', token_type: 'Bearer', expires_in: 0 }),
    ];
    for (const response of failures) {
      fetcher.mockResolvedValueOnce(response);
      await expect(get()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', message: expect.stringMatching(/^Google OAuth could not issue/) });
    }
    fetcher.mockRejectedValueOnce(new Error('upstream-sensitive-text')).mockResolvedValueOnce(oauthResponse('good'));
    await expect(get()).rejects.toThrow(/^Google OAuth could not issue a Vertex AI access token; check the service account key and system clock$/);
    expect(await get()).toBe('good');
  });
});
