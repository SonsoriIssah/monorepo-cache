import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWTPayload } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createGithubOidcVerifier, GITHUB_ACTIONS_ISSUER, type GithubOidcVerifier } from '../src/auth/oidc.js';
import { computeScopes, ScopeError } from '../src/auth/scopes.js';
import { Authenticator, issueCacheToken, StaticTokens, verifyCacheToken } from '../src/auth/tokens.js';
import { makeApp, type TestApp } from './helpers.js';

const AUDIENCE = 'https://cache.test';
const OWNER_ID = 9;

let privateKey: CryptoKey;
let verifier: GithubOidcVerifier;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256' };
  verifier = createGithubOidcVerifier({
    issuer: GITHUB_ACTIONS_ISSUER,
    audience: AUDIENCE,
    keys: createLocalJWKSet({ keys: [jwk] }),
    allowedOwnerIds: new Set([OWNER_ID]),
  });
});

/** A token shaped like the ones GitHub Actions mints (numeric ids as strings). */
function githubToken(claims: Record<string, unknown>, opts: { audience?: string; issuer?: string; expiresIn?: string } = {}) {
  const payload: JWTPayload = {
    repository: 'acme/web',
    repository_id: '101',
    repository_owner: 'acme',
    repository_owner_id: String(OWNER_ID),
    ref: 'refs/heads/main',
    event_name: 'push',
    base_ref: '',
    run_id: '42',
    ...claims,
  };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(opts.issuer ?? GITHUB_ACTIONS_ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setSubject('repo:acme/web:ref:refs/heads/main')
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? '5m')
    .sign(privateKey);
}

describe('computeScopes', () => {
  it.each([
    [{ ref: 'refs/heads/main', eventName: 'push' }, 'refs/heads/main', ['refs/heads/main']],
    [{ ref: 'refs/heads/feat/x', eventName: 'push' }, 'refs/heads/feat/x', ['refs/heads/feat/x', 'refs/heads/main']],
    [
      { ref: 'refs/pull/12/merge', eventName: 'pull_request', baseRef: 'release' },
      'refs/pull/12/merge',
      ['refs/pull/12/merge', 'refs/heads/release', 'refs/heads/main'],
    ],
    [{ ref: 'refs/tags/v1.2.0', eventName: 'push' }, 'refs/tags/v1.2.0', ['refs/tags/v1.2.0', 'refs/heads/main']],
    [{ ref: 'refs/heads/main', eventName: 'pull_request_target' }, null, ['refs/heads/main']],
    [{ ref: 'refs/heads/main', eventName: 'workflow_run' }, null, ['refs/heads/main']],
  ])('%o writes to %s and reads %o', (input, write, read) => {
    expect(computeScopes(input, 'main')).toEqual({ writeScope: write, readScopes: read });
  });

  it.each(['refs/heads/../main', 'refs/remotes/origin/main', 'refs/heads/a b', 'refs/heads/'])('rejects %s', (ref) => {
    expect(() => computeScopes({ ref }, 'main')).toThrow(ScopeError);
  });
});

describe('cache tokens', () => {
  const secret = new TextEncoder().encode('x'.repeat(32));
  const principal = { repoId: 1, ownerId: 2, repo: 'a/b', writeScope: 'refs/heads/main', readScopes: ['refs/heads/main'] };

  it('round-trips a principal', async () => {
    const { token } = await issueCacheToken(principal, secret, 60);
    expect(await verifyCacheToken(token, secret)).toEqual(principal);
  });

  it('rejects expired, tampered and foreign-secret tokens', async () => {
    const { token } = await issueCacheToken(principal, secret, 60);
    const [h, p, s] = token.split('.');
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), rid: 999 })).toString('base64url')}.${s}`;
    await expect(verifyCacheToken(tampered, secret)).rejects.toThrow();
    await expect(verifyCacheToken(token, new TextEncoder().encode('y'.repeat(32)))).rejects.toThrow();
    const expired = await issueCacheToken(principal, secret, -120);
    await expect(verifyCacheToken(expired.token, secret)).rejects.toThrow();
  });

  it('accepts configured static tokens', async () => {
    const statics = new StaticTokens();
    statics.add('dev-token-0123456789', principal);
    const auth = new Authenticator(secret, statics);
    expect(await auth.authenticate('Bearer dev-token-0123456789')).toEqual(principal);
    expect(await auth.authenticate('Bearer dev-token-wrong')).toBeNull();
    expect(await auth.authenticate('Basic abc')).toBeNull();
    expect(await auth.authenticate(undefined)).toBeNull();
  });
});

describe('GitHub OIDC verification', () => {
  it('accepts a valid GitHub Actions token', async () => {
    const claims = await verifier.verify(await githubToken({ ref: 'refs/pull/3/merge', event_name: 'pull_request', base_ref: 'main' }));
    expect(claims).toEqual({
      repositoryId: 101,
      repositoryOwnerId: OWNER_ID,
      repository: 'acme/web',
      ref: 'refs/pull/3/merge',
      eventName: 'pull_request',
      baseRef: 'main',
      runId: '42',
    });
  });

  it('rejects the wrong audience, the wrong issuer and expired tokens with 401', async () => {
    for (const token of [
      await githubToken({}, { audience: 'https://someone-else.test' }),
      await githubToken({}, { issuer: 'https://evil.test' }),
      await githubToken({}, { expiresIn: '-10m' }),
    ]) {
      await expect(verifier.verify(token)).rejects.toMatchObject({ status: 401 });
    }
  });

  it('rejects owners that are not on the allowlist with 403', async () => {
    await expect(verifier.verify(await githubToken({ repository_owner_id: '31337' }))).rejects.toMatchObject({ status: 403 });
  });

  it('rejects tokens missing required claims', async () => {
    await expect(verifier.verify(await githubToken({ repository_id: undefined }))).rejects.toMatchObject({ status: 401 });
  });
});

describe('POST /auth/github-oidc', () => {
  let t: TestApp;
  afterEach(async () => {
    await t.close();
  });

  it('exchanges an OIDC token for a scoped cache token that works on the cache routes', async () => {
    t = await makeApp({ oidc: verifier });
    const res = await t.app.inject({
      method: 'POST',
      url: '/auth/github-oidc',
      payload: { token: await githubToken({ ref: 'refs/heads/feat/x' }) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      repository: 'acme/web',
      writeScope: 'refs/heads/feat/x',
      readScopes: ['refs/heads/feat/x', 'refs/heads/main'],
      turbo: { api: 'https://cache.test', team: 'acme' },
      nx: { server: 'https://cache.test' },
    });

    const authorization = `Bearer ${body.token}`;
    const up = await t.app.inject({
      method: 'PUT',
      url: '/v8/artifacts/abc123',
      headers: { authorization, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('from-oidc'),
    });
    expect(up.statusCode).toBe(202);
    const down = await t.app.inject({ method: 'GET', url: '/v8/artifacts/abc123', headers: { authorization } });
    expect(down.body).toBe('from-oidc');
  });

  it('accepts the OIDC token in the Authorization header too', async () => {
    t = await makeApp({ oidc: verifier });
    const res = await t.app.inject({
      method: 'POST',
      url: '/auth/github-oidc',
      headers: { authorization: `Bearer ${await githubToken({})}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('maps verification failures to 401 and 403', async () => {
    t = await makeApp({ oidc: verifier });
    const bad = await t.app.inject({ method: 'POST', url: '/auth/github-oidc', payload: { token: 'garbage' } });
    expect(bad.statusCode).toBe(401);
    const foreign = await t.app.inject({
      method: 'POST',
      url: '/auth/github-oidc',
      payload: { token: await githubToken({ repository_owner_id: '31337' }) },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toMatchObject({ code: 'owner_not_allowed' });
  });

  it('answers 404 when OIDC is not configured', async () => {
    t = await makeApp();
    const res = await t.app.inject({ method: 'POST', url: '/auth/github-oidc', payload: { token: 'x' } });
    expect(res.statusCode).toBe(404);
  });
});
