import type { Readable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import type { GithubOidcVerifier } from '../auth/oidc.js';
import type { Principal } from '../auth/scopes.js';
import type { Authenticator } from '../auth/tokens.js';
import type { CacheService } from '../cache-service.js';
import type { Config } from '../config.js';
import type { MetadataStore } from '../meta/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export interface RouteContext {
  config: Config;
  auth: Authenticator;
  cache: CacheService;
  meta: MetadataStore;
  oidc: GithubOidcVerifier | null;
}

/**
 * The declared body length: a number, null for a chunked body (some proxies and
 * tunnels re-chunk uploads), or 'invalid' when the body has no usable framing.
 */
export function uploadLength(request: FastifyRequest): number | null | 'invalid' {
  const header = request.headers['content-length'];
  if (header === undefined) {
    return /\bchunked\b/i.test(request.headers['transfer-encoding'] ?? '') ? null : 'invalid';
  }
  if (!/^\d{1,16}$/.test(header)) return 'invalid';
  const value = Number(header);
  return Number.isSafeInteger(value) ? value : 'invalid';
}

/** The request body as a stream. Octet-stream bodies are passed through unparsed. */
export function bodyStream(request: FastifyRequest): Readable {
  const body = request.body as Readable | undefined;
  return body && typeof body.pipe === 'function' ? body : request.raw;
}

export function optionalInt(header: string | string[] | undefined): number | null {
  if (typeof header !== 'string' || !/^\d{1,10}$/.test(header)) return null;
  const value = Number(header);
  return value <= 2_147_483_647 ? value : null;
}

export function optionalString(header: string | string[] | undefined, maxLength: number): string | null {
  return typeof header === 'string' && header.length > 0 && header.length <= maxLength ? header : null;
}

/** Disk and filesystem failures answer 503, which both Turborepo and Nx treat as "carry on without the cache". */
export function isStorageFailure(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT' || code === 'EIO' || code === 'EROFS' || code === 'EMFILE';
}
