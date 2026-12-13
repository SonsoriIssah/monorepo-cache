import type { FastifyPluginAsync } from 'fastify';
import type { CacheEntry, CacheEventRecord } from '../meta/types.js';
import { UploadError } from '../storage/blob-store.js';
import {
  bodyStream,
  isStorageFailure,
  optionalInt,
  optionalString,
  uploadLength,
  type RouteContext,
} from './context.js';

/** Turborepo Remote Cache API (turborepo.dev/api/remote-cache-spec). Hashes are hex. */
const HASH_PATTERN = '^[a-fA-F0-9]{1,128}$';
const HASH_RE = new RegExp(HASH_PATTERN);

interface HashParams {
  hash: string;
}

function error(code: string, message: string) {
  return { code, message };
}

function artifactHeaders(entry: CacheEntry, includeTag: boolean): Record<string, string | number> {
  const headers: Record<string, string | number> = { 'content-length': entry.size };
  if (entry.durationMs !== null) headers['x-artifact-duration'] = entry.durationMs;
  if (entry.gitSha) headers['x-artifact-sha'] = entry.gitSha;
  if (entry.dirtyHash) headers['x-artifact-dirty-hash'] = entry.dirtyHash;
  if (includeTag && entry.tag) headers['x-artifact-tag'] = entry.tag;
  return headers;
}

/** Registered twice: under /v8 (what the turbo client calls) and at the root (as the spec lists it). */
export function turboRoutes(ctx: RouteContext): FastifyPluginAsync {
  return async (app) => {
    app.addHook('onRequest', async (request, reply) => {
      request.principal = await ctx.auth.authenticate(request.headers.authorization);
      if (!request.principal) {
        return reply.code(401).send(error('unauthorized', 'Missing or invalid cache token.'));
      }
    });

    app.get('/artifacts/status', async () => ({ status: 'enabled' }));

    app.head<{ Params: HashParams }>('/artifacts/:hash', async (request, reply) => {
      const { hash } = request.params;
      if (!HASH_RE.test(hash)) return reply.code(400).send();
      const entry = await ctx.cache.lookup(request.principal!, 'turbo', hash);
      if (!entry) return reply.code(404).send();
      return reply.code(200).headers(artifactHeaders(entry, false)).send();
    });

    app.get<{ Params: HashParams }>('/artifacts/:hash', { exposeHeadRoute: false }, async (request, reply) => {
      const { hash } = request.params;
      if (!HASH_RE.test(hash)) return reply.code(400).send(error('bad_request', 'Invalid artifact hash.'));
      const found = await ctx.cache.fetch(request.principal!, 'turbo', hash);
      if (!found) return reply.code(404).send(error('not_found', 'Artifact not found.'));
      return reply
        .code(200)
        .headers({ ...artifactHeaders(found.entry, true), 'content-type': 'application/octet-stream' })
        .send(found.reader.stream);
    });

    app.put<{ Params: HashParams }>('/artifacts/:hash', async (request, reply) => {
      const principal = request.principal!;
      const { hash } = request.params;
      if (!HASH_RE.test(hash)) return reply.code(400).send(error('bad_request', 'Invalid artifact hash.'));
      if (!principal.writeScope) {
        return reply.code(403).send(error('read_only', 'This token can read the cache but not write to it.'));
      }
      const contentLength = uploadLength(request);
      if (contentLength === 'invalid') {
        return reply.code(400).send(error('bad_request', 'A valid Content-Length header or a chunked body is required.'));
      }
      const urls = [`${ctx.config.publicUrl}/v8/artifacts/${hash}`];

      // First writer wins inside a scope: a repeat upload is accepted and ignored.
      if (await ctx.cache.existsInWriteScope(principal, 'turbo', hash)) return reply.code(202).send({ urls });

      try {
        await ctx.cache.store(principal, 'turbo', hash, bodyStream(request), contentLength, {
          durationMs: optionalInt(request.headers['x-artifact-duration']),
          tag: optionalString(request.headers['x-artifact-tag'], 600),
          gitSha: optionalString(request.headers['x-artifact-sha'], 100),
          dirtyHash: optionalString(request.headers['x-artifact-dirty-hash'], 200),
        });
      } catch (err) {
        if (err instanceof UploadError) {
          return reply.code(err.reason === 'too_large' ? 413 : 400).send(error(err.reason, err.message));
        }
        if (isStorageFailure(err)) {
          request.log.error({ err }, 'artifact storage failed');
          return reply.code(503).send(error('storage_unavailable', 'The cache cannot store artifacts right now.'));
        }
        throw err;
      }
      return reply.code(202).send({ urls });
    });

    app.post<{ Body: { hashes: string[] } }>(
      '/artifacts',
      {
        schema: {
          body: {
            type: 'object',
            required: ['hashes'],
            properties: {
              hashes: { type: 'array', maxItems: 1000, items: { type: 'string', pattern: HASH_PATTERN } },
            },
          },
        },
      },
      async (request) => {
        const found = await ctx.cache.lookupMany(request.principal!, 'turbo', request.body.hashes);
        const result: Record<string, { size: number; taskDurationMs: number; tag?: string } | null> = {};
        for (const hash of request.body.hashes) {
          const entry = found.get(hash);
          result[hash] = entry
            ? { size: entry.size, taskDurationMs: entry.durationMs ?? 0, ...(entry.tag ? { tag: entry.tag } : {}) }
            : null;
        }
        return result;
      },
    );

    app.post<{ Body: { sessionId: string; source: 'LOCAL' | 'REMOTE'; event: 'HIT' | 'MISS'; hash: string; duration?: number }[] }>(
      '/artifacts/events',
      {
        schema: {
          body: {
            type: 'array',
            maxItems: 10_000,
            items: {
              type: 'object',
              required: ['sessionId', 'source', 'event', 'hash'],
              properties: {
                sessionId: { type: 'string', maxLength: 100 },
                source: { type: 'string', enum: ['LOCAL', 'REMOTE'] },
                event: { type: 'string', enum: ['HIT', 'MISS'] },
                hash: { type: 'string', pattern: HASH_PATTERN },
                duration: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const principal = request.principal!;
        const events: CacheEventRecord[] = request.body.map((e) => ({
          repoId: principal.repoId,
          tool: 'turbo',
          hash: e.hash,
          kind: e.event === 'HIT' ? 'hit' : 'miss',
          origin: e.source === 'REMOTE' ? 'client_remote' : 'client_local',
          durationMs: e.duration ?? null,
          sessionId: e.sessionId,
        }));
        await ctx.cache.recordClientEvents(events);
        return reply.code(200).send();
      },
    );
  };
}
