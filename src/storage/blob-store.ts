import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type UploadErrorReason = 'too_large' | 'length_mismatch' | 'truncated';

/** An upload that must not be published. Nothing is left readable when this is thrown. */
export class UploadError extends Error {
  constructor(
    readonly reason: UploadErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

export interface StoredBlob {
  /** SHA-256 of the content, hex. Identical content is stored once. */
  storageKey: string;
  size: number;
}

export interface BlobReader {
  stream: Readable;
  size: number;
}

const STORAGE_KEY_RE = /^[0-9a-f]{64}$/;

/**
 * Content-addressed artifact storage on the local filesystem.
 *
 * Writes follow the rule both the Turborepo and Nx docs ask for: stream into a
 * temporary file, verify the byte count against Content-Length, fsync, and only
 * then rename into place. A truncated or mismatched upload never becomes readable.
 *
 * Some proxies (tunnels, CDNs) forward uploads chunked, without Content-Length. A
 * chunked body is complete only when its terminating chunk arrives, and Node errors
 * the request stream otherwise, so truncation is still caught.
 */
export class BlobStore {
  private readonly tmpDir: string;
  private readonly blobDir: string;

  constructor(
    readonly root: string,
    readonly maxBytes: number,
  ) {
    this.tmpDir = join(root, 'tmp');
    this.blobDir = join(root, 'blobs');
  }

  async init(): Promise<void> {
    await mkdir(this.tmpDir, { recursive: true });
    await mkdir(this.blobDir, { recursive: true });
    await this.sweepTmp(60 * 60 * 1000);
  }

  pathFor(storageKey: string): string {
    if (!STORAGE_KEY_RE.test(storageKey)) throw new Error(`invalid storage key: ${storageKey}`);
    return join(this.blobDir, storageKey.slice(0, 2), storageKey.slice(2, 4), storageKey);
  }

  /** `expectedLength` is the declared Content-Length, or null for a chunked body. */
  async write(source: Readable, expectedLength: number | null): Promise<StoredBlob> {
    if (expectedLength !== null) {
      if (!Number.isSafeInteger(expectedLength) || expectedLength < 0) {
        throw new UploadError('length_mismatch', 'Content-Length must be a non-negative integer');
      }
      if (expectedLength > this.maxBytes) {
        throw new UploadError('too_large', `artifact is ${expectedLength} bytes; the limit is ${this.maxBytes}`);
      }
    }

    const maxBytes = this.maxBytes;
    const tmpPath = join(this.tmpDir, randomUUID());
    const hash = createHash('sha256');
    let received = 0;
    let overflowed = false;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (expectedLength !== null && received > expectedLength) {
          callback(new UploadError('length_mismatch', `received more than the declared ${expectedLength} bytes`));
          return;
        }
        if (expectedLength === null && received > maxBytes) {
          // Keep reading and discarding, so the client gets an answer instead of a reset socket.
          overflowed = true;
          callback();
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    let complete = false;
    try {
      try {
        await pipeline(source, meter, createWriteStream(tmpPath, { flags: 'wx' }));
      } catch (err) {
        if (err instanceof UploadError) throw err;
        // The client went away mid-body (abort, reset, premature close).
        const of = expectedLength === null ? '' : ` of ${expectedLength}`;
        throw new UploadError('truncated', `upload ended early after ${received}${of} bytes`);
      }
      if (overflowed) {
        throw new UploadError('too_large', `artifact is over the ${maxBytes}-byte limit`);
      }
      if (expectedLength !== null && received !== expectedLength) {
        throw new UploadError('length_mismatch', `declared ${expectedLength} bytes, received ${received}`);
      }
      // fsync applies to the file, not the descriptor: flush before the rename publishes it.
      const file = await open(tmpPath, 'r+');
      try {
        await file.sync();
      } finally {
        await file.close();
      }
      complete = true;
    } finally {
      if (!complete) await rm(tmpPath, { force: true });
    }

    const storageKey = hash.digest('hex');
    const finalPath = this.pathFor(storageKey);
    await mkdir(dirname(finalPath), { recursive: true });
    if (await exists(finalPath)) {
      // Same bytes were stored before (another branch, another job). Keep one copy.
      await rm(tmpPath, { force: true });
    } else {
      try {
        await rename(tmpPath, finalPath);
      } catch (err) {
        // A concurrent writer may have renamed identical content into place first.
        await rm(tmpPath, { force: true });
        if (!(await exists(finalPath))) throw err;
      }
    }
    return { storageKey, size: received };
  }

  /**
   * Opens the blob before returning, so a concurrent eviction can't pull the file
   * out from under a download that has already started (POSIX unlink semantics).
   */
  async openRead(storageKey: string): Promise<BlobReader | null> {
    let handle;
    try {
      handle = await open(this.pathFor(storageKey), 'r');
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    const { size } = await handle.stat();
    return { stream: handle.createReadStream(), size };
  }

  async delete(storageKey: string): Promise<void> {
    await rm(this.pathFor(storageKey), { force: true });
  }

  /** Removes temp files left behind by a crash mid-upload. */
  async sweepTmp(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs;
    let removed = 0;
    for (const name of await readdir(this.tmpDir)) {
      const path = join(this.tmpDir, name);
      const info = await stat(path).catch(() => null);
      if (info && info.mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed++;
      }
    }
    return removed;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}
