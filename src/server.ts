import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { GithubOidcVerifier } from './auth/oidc.js';
import { computeScopes } from './auth/scopes.js';
import { Authenticator, StaticTokens } from './auth/tokens.js';
import { CacheService } from './cache-service.js';
import { defaultBranchFor, type Config } from './config.js';
import type { MetadataStore } from './meta/types.js';
import { authRoutes } from './routes/auth.js';
import type { RouteContext } from './routes/context.js';
import { nxRoutes } from './routes/nx.js';
import { statsRoutes } from './routes/stats.js';
import { turboRoutes } from './routes/turbo.js';
import type { BlobStore } from './storage/blob-store.js';

export interface AppDeps {
  config: Config;
  blobs: BlobStore;
  meta: MetadataStore;
  oidc: GithubOidcVerifier | null;
}

export async function buildServer(
  deps: AppDeps,
  options: { logger?: FastifyServerOptions['logger'] } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    // Nx allows uploads up to 10 minutes; leave headroom on slow links.
    requestTimeout: 15 * 60_000,
    // JSON bodies only (queries, events); artifact bodies are streamed and limited separately.
    bodyLimit: 4 * 1024 * 1024,
  });

  // Artifact bodies pass through unparsed so they can be streamed to disk.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
  app.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
  app.decorateRequest('principal', null);

  const staticTokens = new StaticTokens();
  for (const spec of deps.config.staticTokens) {
    const scopes = computeScopes(spec, defaultBranchFor(deps.config, spec.repo));
    staticTokens.add(spec.token, { repoId: spec.repoId, ownerId: spec.ownerId, repo: spec.repo, ...scopes });
    await deps.meta.upsertRepo({ githubRepoId: spec.repoId, githubOwnerId: spec.ownerId, fullName: spec.repo });
  }

  const ctx: RouteContext = {
    config: deps.config,
    auth: new Authenticator(deps.config.tokenSecret, staticTokens),
    cache: new CacheService(deps.blobs, deps.meta, app.log),
    meta: deps.meta,
    oidc: deps.oidc,
  };

  await app.register(turboRoutes(ctx), { prefix: '/v8' });
  await app.register(turboRoutes(ctx));
  await app.register(nxRoutes(ctx));
  await app.register(authRoutes(ctx));
  await app.register(statsRoutes(ctx));
  app.get('/healthz', async () => ({ ok: true }));

  return app;
}
