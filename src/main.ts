import { join } from 'node:path';
import { createGithubOidcVerifier, githubJwks } from './auth/oidc.js';
import { loadConfig } from './config.js';
import { MemoryMetadataStore } from './meta/memory.js';
import { PostgresMetadataStore } from './meta/postgres.js';
import type { MetadataStore } from './meta/types.js';
import { buildServer } from './server.js';
import { BlobStore } from './storage/blob-store.js';

const config = loadConfig();

const blobs = new BlobStore(join(config.dataDir, 'artifacts'), config.maxArtifactBytes);
await blobs.init();

const meta: MetadataStore = config.databaseUrl
  ? new PostgresMetadataStore(config.databaseUrl)
  : new MemoryMetadataStore();
await meta.init();

const oidc = config.oidc.enabled
  ? createGithubOidcVerifier({
      issuer: config.oidc.issuer,
      audience: config.oidc.audience,
      keys: githubJwks(config.oidc.jwksUrl),
      allowedOwnerIds: config.oidc.allowedOwnerIds,
    })
  : null;

const app = await buildServer({ config, blobs, meta, oidc }, { logger: { level: config.logLevel } });

if (!config.databaseUrl) app.log.warn('DATABASE_URL is not set: metadata is in memory and is lost on restart');
if (config.tokenSecretGenerated) app.log.warn('TOKEN_SECRET is not set: issued tokens stop working on restart');
if (!oidc) app.log.warn('ALLOWED_OWNER_IDS is not set: GitHub OIDC exchange is disabled');
if (!oidc && config.staticTokens.length === 0) app.log.warn('no OIDC and no STATIC_TOKENS: nobody can authenticate');
if (config.oidc.allowedOwnerIds === 'any') app.log.warn('ALLOWED_OWNER_IDS=*: any GitHub repository can use this cache');

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await meta.close();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ host: config.host, port: config.port });
