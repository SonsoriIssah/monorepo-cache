import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { GithubOidcVerifier } from '../src/auth/oidc.js';
import { computeScopes, type Principal, type ScopeInput } from '../src/auth/scopes.js';
import { issueCacheToken } from '../src/auth/tokens.js';
import { loadConfig, type Config } from '../src/config.js';
import { MemoryMetadataStore } from '../src/meta/memory.js';
import { buildServer } from '../src/server.js';
import { BlobStore } from '../src/storage/blob-store.js';

export interface TestApp {
  app: FastifyInstance;
  meta: MemoryMetadataStore;
  blobs: BlobStore;
  config: Config;
  root: string;
  close(): Promise<void>;
}

export const ACME_WEB = { repoId: 101, ownerId: 9, repo: 'acme/web' };
export const ACME_API = { repoId: 202, ownerId: 9, repo: 'acme/api' };

export async function makeApp(
  options: { env?: Record<string, string>; oidc?: GithubOidcVerifier | null } = {},
): Promise<TestApp> {
  const root = await mkdtemp(join(tmpdir(), 'monorepo-cache-test-'));
  const config = loadConfig({ DATA_DIR: root, PUBLIC_URL: 'https://cache.test', ...options.env });
  const blobs = new BlobStore(join(root, 'artifacts'), config.maxArtifactBytes);
  await blobs.init();
  const meta = new MemoryMetadataStore();
  for (const repo of [ACME_WEB, ACME_API]) {
    await meta.upsertRepo({ githubRepoId: repo.repoId, githubOwnerId: repo.ownerId, fullName: repo.repo });
  }
  const app = await buildServer({ config, blobs, meta, oidc: options.oidc ?? null });
  return {
    app,
    meta,
    blobs,
    config,
    root,
    async close() {
      await app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function principalFor(repo: typeof ACME_WEB, input: ScopeInput): Principal {
  return { ...repo, ...computeScopes(input, 'main') };
}

export async function bearer(config: Config, principal: Principal): Promise<{ authorization: string }> {
  const { token } = await issueCacheToken(principal, config.tokenSecret, 3600);
  return { authorization: `Bearer ${token}` };
}

/** Polls until the predicate holds; for effects that settle after the response (fire-and-forget writes). */
export async function eventually(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}
