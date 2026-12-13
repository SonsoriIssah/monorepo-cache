import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACME_WEB, bearer, makeApp, principalFor, type TestApp } from './helpers.js';

let t: TestApp;
let main: { authorization: string };

beforeEach(async () => {
  t = await makeApp({ env: { MAX_ARTIFACT_BYTES: '1024' } });
  main = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'push' }));
});

afterEach(async () => {
  await t.close();
});

const HASH = '18301740283652470123';

function put(headers: Record<string, string>, body: Buffer | string, hash = HASH) {
  return t.app.inject({
    method: 'PUT',
    url: `/v1/cache/${hash}`,
    headers: { ...headers, 'content-type': 'application/octet-stream' },
    payload: Buffer.from(body),
  });
}

describe('Nx protocol', () => {
  it('answers 401 in plain text without a token', async () => {
    const res = await t.app.inject({ method: 'GET', url: `/v1/cache/${HASH}` });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('stores with 200, serves with 200, and treats unknown hashes as 404 misses', async () => {
    expect((await put(main, 'nx-tar')).statusCode).toBe(200);
    const got = await t.app.inject({ method: 'GET', url: `/v1/cache/${HASH}`, headers: main });
    expect(got.statusCode).toBe(200);
    expect(got.body).toBe('nx-tar');
    expect(got.headers['content-length']).toBe('6');
    expect((await t.app.inject({ method: 'GET', url: '/v1/cache/999', headers: main })).statusCode).toBe(404);
  });

  it('answers 409 when the hash is already stored, as the spec requires', async () => {
    await put(main, 'first');
    expect((await put(main, 'second')).statusCode).toBe(409);
    const got = await t.app.inject({ method: 'GET', url: `/v1/cache/${HASH}`, headers: main });
    expect(got.body).toBe('first');
  });

  it('answers 403 (Nx skips the upload) for read-only tokens and oversized artifacts', async () => {
    const readOnly = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'workflow_run' }));
    expect((await put(readOnly, 'x')).statusCode).toBe(403);
    const tooBig = await put(main, Buffer.alloc(2048));
    expect(tooBig.statusCode).toBe(403);
    expect(tooBig.body).toMatch(/upload skipped/);
  });

  it('lets exactly one of many concurrent uploads of a hash win', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => put(main, `payload-${i}`)));
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(11);
    const winner = results.findIndex((r) => r.statusCode === 200);
    const got = await t.app.inject({ method: 'GET', url: `/v1/cache/${HASH}`, headers: main });
    expect(got.body).toBe(`payload-${winner}`);
  });
});
