import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BlobStore, UploadError } from '../src/storage/blob-store.js';

let root: string;
let store: BlobStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'blob-store-'));
  store = new BlobStore(root, 1024 * 1024);
  await store.init();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function tmpFiles(): Promise<string[]> {
  return readdir(join(root, 'tmp'));
}

describe('BlobStore', () => {
  it('stores content under its sha256 and reads it back', async () => {
    const blob = await store.write(Readable.from([Buffer.from('hello '), Buffer.from('world')]), 11);
    expect(blob).toEqual({
      storageKey: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
      size: 11,
    });
    const reader = await store.openRead(blob.storageKey);
    expect(reader?.size).toBe(11);
    expect(await text(reader!.stream)).toBe('hello world');
    expect(await tmpFiles()).toEqual([]);
  });

  it('stores identical content once', async () => {
    const a = await store.write(Readable.from([Buffer.from('same')]), 4);
    const b = await store.write(Readable.from([Buffer.from('same')]), 4);
    expect(a.storageKey).toBe(b.storageKey);
    expect(await readFile(store.pathFor(a.storageKey), 'utf8')).toBe('same');
    expect(await tmpFiles()).toEqual([]);
  });

  it('rejects a body shorter than Content-Length and publishes nothing', async () => {
    await expect(store.write(Readable.from([Buffer.from('short')]), 10)).rejects.toMatchObject({
      reason: 'length_mismatch',
    });
    expect(await tmpFiles()).toEqual([]);
    expect(await readdir(join(root, 'blobs'))).toEqual([]);
  });

  it('rejects a body longer than Content-Length', async () => {
    await expect(store.write(Readable.from([Buffer.from('much too long')]), 4)).rejects.toMatchObject({
      reason: 'length_mismatch',
    });
    expect(await tmpFiles()).toEqual([]);
  });

  it('treats a stream that errors mid-body as truncated', async () => {
    const source = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.destroy(new Error('socket hang up'));
      },
    });
    await expect(store.write(source, 100)).rejects.toMatchObject({ reason: 'truncated' });
    expect(await tmpFiles()).toEqual([]);
    expect(await readdir(join(root, 'blobs'))).toEqual([]);
  });

  it('refuses artifacts over the size limit before reading them', async () => {
    const err = await store.write(Readable.from([]), 2 * 1024 * 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).reason).toBe('too_large');
  });

  it('stores a body of unknown length (chunked upload)', async () => {
    const blob = await store.write(Readable.from([Buffer.from('hello '), Buffer.from('world')]), null);
    expect(blob.size).toBe(11);
    expect(blob.storageKey).toBe('b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');
  });

  it('reads past the limit of an unknown-length body, then refuses it', async () => {
    const small = new BlobStore(root, 10);
    let consumed = 0;
    const source = Readable.from(
      (function* () {
        for (let i = 0; i < 5; i++) {
          consumed++;
          yield Buffer.alloc(8);
        }
      })(),
    );
    await expect(small.write(source, null)).rejects.toMatchObject({ reason: 'too_large' });
    expect(consumed).toBe(5); // drained, so an HTTP client still gets a reply
    expect(await tmpFiles()).toEqual([]);
    expect(await readdir(join(root, 'blobs'))).toEqual([]);
  });

  it('returns null for unknown blobs', async () => {
    expect(await store.openRead('0'.repeat(64))).toBeNull();
  });

  it('handles concurrent writes of the same content', async () => {
    const payload = Buffer.alloc(64 * 1024, 7);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.write(Readable.from([payload]), payload.length)),
    );
    expect(new Set(results.map((r) => r.storageKey)).size).toBe(1);
    expect(await tmpFiles()).toEqual([]);
    expect((await readFile(store.pathFor(results[0]!.storageKey))).equals(payload)).toBe(true);
  });
});
