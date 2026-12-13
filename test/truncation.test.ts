import { readdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACME_WEB, bearer, eventually, makeApp, principalFor, type TestApp } from './helpers.js';

/**
 * A real TCP client that declares a large body, sends part of it, then drops the
 * connection: what a cancelled CI job or a network failure looks like to the server.
 */
let t: TestApp;
let port: number;
let auth: { authorization: string };

beforeEach(async () => {
  t = await makeApp();
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  port = (t.app.server.address() as { port: number }).port;
  auth = await bearer(t.config, principalFor(ACME_WEB, { ref: 'refs/heads/main', eventName: 'push' }));
});

afterEach(async () => {
  await t.close();
});

function abortedUpload(path: string, declared: number, sent: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `PUT ${path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${auth.authorization}\r\n` +
          `Content-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n`,
      );
      socket.write(Buffer.alloc(sent, 1), () => {
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
    });
    socket.on('error', reject);
  });
}

async function tmpIsEmpty(): Promise<boolean> {
  return (await readdir(join(t.blobs.root, 'tmp'))).length === 0;
}

function completeUpload(path: string, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = '';
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `PUT ${path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${auth.authorization}\r\nConnection: close\r\n` +
          `Content-Type: application/octet-stream\r\nContent-Length: ${size}\r\n\r\n`,
      );
      socket.write(Buffer.alloc(size, 1)); // not end(): a half-closed socket makes Node drop the reply
    });
    socket.on('data', (chunk) => (response += chunk.toString()));
    socket.on('end', () => resolve(response.split('\r\n')[0] ?? ''));
    socket.on('error', reject);
  });
}

describe('aborted uploads', () => {
  it('control: the same raw-socket path with a complete body is stored', async () => {
    expect(await completeUpload('/v8/artifacts/c0ffee', 100_000)).toBe('HTTP/1.1 202 Accepted');
    const res = await t.app.inject({ method: 'GET', url: '/v8/artifacts/c0ffee', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.length).toBe(100_000);
  });

  it('never publishes a truncated Turborepo artifact', async () => {
    await abortedUpload('/v8/artifacts/abcdef', 100_000, 4_000);
    await eventually(tmpIsEmpty);
    const res = await t.app.inject({ method: 'GET', url: '/v8/artifacts/abcdef', headers: auth });
    expect(res.statusCode).toBe(404);
    expect(await readdir(join(t.blobs.root, 'blobs'))).toEqual([]);
  });

  it('never publishes a truncated Nx artifact, so a later upload can still succeed', async () => {
    await abortedUpload('/v1/cache/12345', 100_000, 4_000);
    await eventually(tmpIsEmpty);
    expect((await t.app.inject({ method: 'GET', url: '/v1/cache/12345', headers: auth })).statusCode).toBe(404);
    // The Nx docs' failure mode: a half-stored entry would answer this retry with 409 forever.
    const retry = await t.app.inject({
      method: 'PUT',
      url: '/v1/cache/12345',
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('complete'),
    });
    expect(retry.statusCode).toBe(200);
  });
});
