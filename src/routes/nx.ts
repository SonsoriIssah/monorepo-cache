import type { FastifyPluginAsync } from 'fastify';
import { UploadError } from '../storage/blob-store.js';
import { bodyStream, isStorageFailure, uploadLength, type RouteContext } from './context.js';

/**
 * Nx custom remote cache (nx.dev, "Self-hosted remote cache"). Status codes matter:
 * Nx treats 404 on GET, and 403 or 409 on PUT, as normal answers; 408, 429 and 5xx as
 * "warn and rebuild locally"; but 401 and any other 4xx stop the user's whole run.
 */
const HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface HashParams {
  hash: string;
}

export function nxRoutes(ctx: RouteContext): FastifyPluginAsync {
  return async (app) => {
    app.addHook('onRequest', async (request, reply) => {
      request.principal = await ctx.auth.authenticate(request.headers.authorization);
      if (!request.principal) {
        return reply.code(401).type('text/plain').send('Missing or invalid cache token.');
      }
    });

    app.get<{ Params: HashParams }>('/v1/cache/:hash', { exposeHeadRoute: false }, async (request, reply) => {
      const { hash } = request.params;
      if (!HASH_RE.test(hash)) return reply.code(404).send();
      const found = await ctx.cache.fetch(request.principal!, 'nx', hash);
      if (!found) return reply.code(404).send();
      return reply
        .code(200)
        .headers({ 'content-type': 'application/octet-stream', 'content-length': found.reader.size })
        .send(found.reader.stream);
    });

    app.put<{ Params: HashParams }>('/v1/cache/:hash', async (request, reply) => {
      const principal = request.principal!;
      const { hash } = request.params;
      // 403 makes Nx skip the upload; a 400 would stop the user's run.
      if (!HASH_RE.test(hash)) return reply.code(403).type('text/plain').send('Unsupported hash format; upload skipped.');
      if (!principal.writeScope) {
        return reply.code(403).type('text/plain').send('This token is read-only for this branch; upload skipped.');
      }
      const contentLength = uploadLength(request);
      if (contentLength === 'invalid') {
        return reply.code(400).type('text/plain').send('A valid Content-Length header or a chunked body is required.');
      }

      if (await ctx.cache.existsInWriteScope(principal, 'nx', hash)) return reply.code(409).send();

      try {
        const result = await ctx.cache.store(principal, 'nx', hash, bodyStream(request), contentLength, {
          durationMs: null,
          tag: null,
          gitSha: null,
          dirtyHash: null,
        });
        return reply.code(result === 'created' ? 200 : 409).send();
      } catch (err) {
        if (err instanceof UploadError) {
          if (err.reason === 'too_large') {
            return reply.code(403).type('text/plain').send(`${err.message}; upload skipped.`);
          }
          return reply.code(400).type('text/plain').send(err.message);
        }
        if (isStorageFailure(err)) {
          request.log.error({ err }, 'artifact storage failed');
          return reply.code(503).type('text/plain').send('The cache cannot store artifacts right now.');
        }
        throw err;
      }
    });
  };
}
