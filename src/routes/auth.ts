import type { FastifyPluginAsync } from 'fastify';
import { OidcError } from '../auth/oidc.js';
import { computeScopes, ScopeError, type Principal } from '../auth/scopes.js';
import { issueCacheToken } from '../auth/tokens.js';
import { defaultBranchFor } from '../config.js';
import type { RouteContext } from './context.js';

/**
 * Swaps a GitHub Actions OIDC token for a short-lived, repository-scoped cache token,
 * so a workflow never needs a stored secret.
 */
export function authRoutes(ctx: RouteContext): FastifyPluginAsync {
  return async (app) => {
    app.post<{ Body: { token?: string } | undefined }>('/auth/github-oidc', async (request, reply) => {
      if (!ctx.oidc) {
        return reply.code(404).send({ code: 'oidc_disabled', message: 'OIDC exchange is not configured on this server.' });
      }
      const fromBody = request.body && typeof request.body.token === 'string' ? request.body.token : null;
      const fromHeader = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? null;
      const oidcToken = fromBody ?? fromHeader;
      if (!oidcToken) {
        return reply.code(400).send({ code: 'bad_request', message: 'Send the GitHub OIDC token as {"token": "..."}.' });
      }

      let principal: Principal;
      try {
        const claims = await ctx.oidc.verify(oidcToken);
        const scopes = computeScopes(
          { ref: claims.ref, eventName: claims.eventName, baseRef: claims.baseRef },
          defaultBranchFor(ctx.config, claims.repository),
        );
        principal = {
          repoId: claims.repositoryId,
          ownerId: claims.repositoryOwnerId,
          repo: claims.repository,
          ...scopes,
        };
      } catch (err) {
        if (err instanceof OidcError) {
          const code = err.status === 403 ? 'owner_not_allowed' : 'invalid_oidc_token';
          return reply.code(err.status).send({ code, message: err.message });
        }
        if (err instanceof ScopeError) return reply.code(403).send({ code: 'unsupported_ref', message: err.message });
        throw err;
      }

      await ctx.meta.upsertRepo({
        githubRepoId: principal.repoId,
        githubOwnerId: principal.ownerId,
        fullName: principal.repo,
      });
      const issued = await issueCacheToken(principal, ctx.config.tokenSecret, ctx.config.tokenTtlSeconds);
      request.log.info(
        { repo: principal.repo, writeScope: principal.writeScope, readScopes: principal.readScopes },
        'issued cache token',
      );
      return {
        token: issued.token,
        expiresAt: issued.expiresAt.toISOString(),
        repository: principal.repo,
        writeScope: principal.writeScope,
        readScopes: principal.readScopes,
        turbo: { api: ctx.config.publicUrl, team: principal.repo.split('/')[0] },
        nx: { server: ctx.config.publicUrl },
      };
    });
  };
}
