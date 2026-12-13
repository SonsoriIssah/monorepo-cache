import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACME_API, ACME_WEB, bearer, eventually, makeApp, principalFor, type TestApp } from './helpers.js';

let t: TestApp;
let main: { authorization: string };

beforeEach(async () => {
  t = await makeApp();
  main = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'push' }));
});

afterEach(async () => {
  await t.close();
});

const HASH = 'a1b2c3d4e5f60718';

async function put(headers: Record<string, string>, hash: string, body: string, extra: Record<string, string> = {}) {
  return t.app.inject({
    method: 'PUT',
    url: `/v8/artifacts/${hash}?teamId=team_acme`,
    headers: { ...headers, 'content-type': 'application/octet-stream', ...extra },
    payload: Buffer.from(body),
  });
}

async function get(headers: Record<string, string>, hash: string) {
  return t.app.inject({ method: 'GET', url: `/v8/artifacts/${hash}?teamId=team_acme`, headers });
}

describe('Turborepo protocol', () => {
  it('requires a token on every route', async () => {
    for (const url of ['/v8/artifacts/status', `/v8/artifacts/${HASH}`, '/artifacts/status']) {
      const res = await t.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: 'unauthorized' });
    }
    const forged = await t.app.inject({
      method: 'GET',
      url: '/v8/artifacts/status',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(forged.statusCode).toBe(401);
  });

  it('reports status under /v8 and at the root, as the spec lists it', async () => {
    for (const url of ['/v8/artifacts/status', '/artifacts/status']) {
      const res = await t.app.inject({ method: 'GET', url, headers: main });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'enabled' });
    }
  });

  it('round-trips an artifact with its metadata headers', async () => {
    const up = await put(main, HASH, 'tarball-bytes', {
      'x-artifact-duration': '4200',
      'x-artifact-tag': 'c2lnbmF0dXJl',
      'x-artifact-sha': 'deadbeef',
      'x-artifact-dirty-hash': 'f00d',
    });
    expect(up.statusCode).toBe(202);
    expect(up.json()).toEqual({ urls: [`https://cache.test/v8/artifacts/${HASH}`] });

    const down = await get(main, HASH);
    expect(down.statusCode).toBe(200);
    expect(down.body).toBe('tarball-bytes');
    expect(down.headers['content-type']).toBe('application/octet-stream');
    expect(down.headers['content-length']).toBe('13');
    expect(down.headers['x-artifact-duration']).toBe('4200');
    expect(down.headers['x-artifact-tag']).toBe('c2lnbmF0dXJl');
    expect(down.headers['x-artifact-sha']).toBe('deadbeef');
    expect(down.headers['x-artifact-dirty-hash']).toBe('f00d');

    const head = await t.app.inject({ method: 'HEAD', url: `/v8/artifacts/${HASH}`, headers: main });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('13');
    expect(head.headers['x-artifact-duration']).toBe('4200');
    expect(head.headers['x-artifact-tag']).toBeUndefined();
    expect(head.body).toBe('');
  });

  it('answers 404 for unknown artifacts on GET and HEAD', async () => {
    expect((await get(main, 'ffff')).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'HEAD', url: '/v8/artifacts/ffff', headers: main })).statusCode).toBe(404);
  });

  it('rejects hashes that are not hex', async () => {
    expect((await put(main, 'not-hex', 'x')).statusCode).toBe(400);
    expect((await get(main, '..%2F..%2Fetc')).statusCode).toBe(400);
  });

  it('keeps the first upload when a hash is uploaded twice in one scope', async () => {
    await put(main, HASH, 'first');
    const second = await put(main, HASH, 'second');
    expect(second.statusCode).toBe(202);
    expect((await get(main, HASH)).body).toBe('first');
  });

  it('answers batch queries with info or null', async () => {
    await put(main, HASH, 'abc', { 'x-artifact-duration': '77', 'x-artifact-tag': 'dGFn' });
    const res = await t.app.inject({
      method: 'POST',
      url: '/v8/artifacts',
      headers: main,
      payload: { hashes: [HASH, 'beef'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ [HASH]: { size: 3, taskDurationMs: 77, tag: 'dGFn' }, beef: null });
  });

  it('records client events and serves stats', async () => {
    await put(main, HASH, 'abc', { 'x-artifact-duration': '1500' });
    await get(main, HASH);
    await get(main, 'beef');
    const events = await t.app.inject({
      method: 'POST',
      url: '/v8/artifacts/events',
      headers: main,
      payload: [{ sessionId: '0f7c1a3e-1111-4222-8333-944455556666', source: 'REMOTE', event: 'HIT', hash: HASH, duration: 1500 }],
    });
    expect(events.statusCode).toBe(200);
    await eventually(() => t.meta.events.filter((e) => e.origin === 'server').length === 3);
    expect(t.meta.events.some((e) => e.origin === 'client_remote' && e.kind === 'hit')).toBe(true);

    const stats = await t.app.inject({ method: 'GET', url: '/api/stats', headers: main });
    expect(stats.json()).toMatchObject({
      repository: 'acme/web',
      entries: 1,
      storedBytes: 3,
      hits: 1,
      misses: 1,
      uploads: 1,
      timeSavedMs: 1500,
      hitRate: 0.5,
    });
  });
});

describe('branch scoping (cache poisoning protection)', () => {
  it('lets a feature branch read main but keeps its own writes out of main', async () => {
    const feature = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/feat/login', eventName: 'push' }));
    await put(main, HASH, 'built-on-main');

    const read = await get(feature, HASH);
    expect(read.statusCode).toBe(200);
    expect(read.body).toBe('built-on-main');

    expect((await put(feature, 'beef', 'feature-only')).statusCode).toBe(202);
    expect((await get(feature, 'beef')).body).toBe('feature-only');
    expect((await get(main, 'beef')).statusCode).toBe(404);
  });

  it('never lets a pull request overwrite what main will download', async () => {
    const pr = await bearer(
      t.config,
      principalFor(ACME_WEB, { ref: 'refs/pull/7/merge', eventName: 'pull_request', baseRef: 'main' }),
    );
    // The PR computes a hash that main will also compute, and uploads poisoned output first.
    expect((await put(pr, HASH, 'poisoned')).statusCode).toBe(202);
    // Main misses (the poisoned artifact is in the PR's scope only), builds, and uploads the real one.
    expect((await get(main, HASH)).statusCode).toBe(404);
    expect((await put(main, HASH, 'genuine')).statusCode).toBe(202);
    expect((await get(main, HASH)).body).toBe('genuine');
  });

  it('gives pull_request_target jobs a read-only token', async () => {
    const prt = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'pull_request_target' }));
    await put(main, HASH, 'genuine');
    expect((await get(prt, HASH)).body).toBe('genuine');
    const write = await put(prt, 'beef', 'pr-controlled');
    expect(write.statusCode).toBe(403);
    expect(write.json()).toMatchObject({ code: 'read_only' });
  });

  it('isolates repositories from each other', async () => {
    const otherRepo = await bearer(t.config, principalFor(ACME_API, { ref: 'refs/heads/main', eventName: 'push' }));
    await put(main, HASH, 'web-artifact');
    expect((await get(otherRepo, HASH)).statusCode).toBe(404);
  });
});
