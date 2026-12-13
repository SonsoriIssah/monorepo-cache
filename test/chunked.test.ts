import { readdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACME_WEB, bearer, eventually, makeApp, principalFor, type TestApp } from './helpers.js';

/**
 * Tunnels and proxies may forward an upload chunked, with no Content-Length. These
 * tests speak raw HTTP/1.1 so the framing is exactly what such a proxy sends.
 */
let t: TestApp;
let port: number;
let auth: { authorization: string };

beforeEach(async () => {
  t = await makeApp({ env: { MAX_ARTIFACT_BYTES: '4096' } });
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  port = (t.app.server.address() as { port: number }).port;
  auth = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'push' }));
});

afterEach(async () => {
  await t.close();
});

/** Sends a chunked PUT. Returns the status line, or '' when the body is cut off unfinished. */
function chunkedPut(path: string, chunks: Buffer[], finish: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = '';
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `PUT ${path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${auth.authorization}\r\nConnection: close\r\n` +
          'Content-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n',
      );
      for (const chunk of chunks) {
        socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        socket.write('\r\n');
      }
      if (finish) {
        socket.write('0\r\n\r\n');
      } else {
        setTimeout(() => {
          socket.destroy();
          resolve('');
        }, 50);
      }
    });
    socket.on('data', (chunk) => (response += chunk.toString()));
    socket.on('end', () => resolve(response.split('\r\n')[0] ?? ''));
    socket.on('error', reject);
  });
}

const parts = (n: number, size: number) => Array.from({ length: n }, (_, i) => Buffer.alloc(size, i + 1));

describe('chunked uploads', () => {
  it('stores a complete chunked Turborepo upload', async () => {
    expect(await chunkedPut('/v8/artifacts/abc1', parts(3, 1000), true)).toBe('HTTP/1.1 202 Accepted');
    const res = await t.app.inject({ method: 'GET', url: '/v8/artifacts/abc1', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload).toEqual(Buffer.concat(parts(3, 1000)));
  });

  it('stores a complete chunked Nx upload', async () => {
    expect(await chunkedPut('/v1/cache/123', parts(2, 500), true)).toBe('HTTP/1.1 200 OK');
    const res = await t.app.inject({ method: 'GET', url: '/v1/cache/123', headers: auth });
    expect(res.headers['content-length']).toBe('1000');
  });

  it('publishes nothing when a chunked upload stops before its final chunk', async () => {
    expect(await chunkedPut('/v1/cache/456', parts(2, 500), false)).toBe('');
    await eventually(async () => (await readdir(join(t.blobs.root, 'tmp'))).length === 0);
    expect((await t.app.inject({ method: 'GET', url: '/v1/cache/456', headers: auth })).statusCode).toBe(404);
    expect(await readdir(join(t.blobs.root, 'blobs'))).toEqual([]);
  });

  it('answers an oversized chunked upload instead of resetting the connection', async () => {
    // Nx skips the upload on 403; Turborepo gets 413. Neither stops the build.
    expect(await chunkedPut('/v1/cache/789', parts(5, 1000), true)).toBe('HTTP/1.1 403 Forbidden');
    expect(await chunkedPut('/v8/artifacts/def2', parts(5, 1000), true)).toBe('HTTP/1.1 413 Payload Too Large');
    expect(await readdir(join(t.blobs.root, 'blobs'))).toEqual([]);
  });

  it('still rejects a malformed Content-Length', async () => {
    const res = await t.app.inject({
      method: 'PUT',
      url: '/v8/artifacts/abc9',
      headers: { ...auth, 'content-type': 'application/octet-stream', 'content-length': 'nope' },
      payload: Buffer.from('x'),
    });
    expect(res.statusCode).toBe(400);
  });
});
