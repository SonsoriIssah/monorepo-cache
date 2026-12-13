import type { FastifyPluginAsync } from 'fastify';
import type { RouteContext } from './context.js';

/** Per-repository numbers for the token's own repository: the evidence for "is this worth it?". */
export function statsRoutes(ctx: RouteContext): FastifyPluginAsync {
  return async (app) => {
    app.get('/api/stats', async (request, reply) => {
      const principal = await ctx.auth.authenticate(request.headers.authorization);
      if (!principal) return reply.code(401).send({ code: 'unauthorized', message: 'Missing or invalid cache token.' });
      const stats = await ctx.meta.stats(principal.repoId);
      const lookups = stats.hits + stats.misses;
      return {
        repository: principal.repo,
        writeScope: principal.writeScope,
        readScopes: principal.readScopes,
        ...stats,
        hitRate: lookups === 0 ? null : Number((stats.hits / lookups).toFixed(4)),
      };
    });
  };
}
