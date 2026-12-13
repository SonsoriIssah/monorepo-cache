import { createHash, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { Principal } from './scopes.js';

const ISSUER = 'monorepo-cache';
const AUDIENCE = 'monorepo-cache';

export interface IssuedToken {
  token: string;
  expiresAt: Date;
}

export async function issueCacheToken(principal: Principal, secret: Uint8Array, ttlSeconds: number): Promise<IssuedToken> {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttlSeconds;
  const token = await new SignJWT({
    rid: principal.repoId,
    oid: principal.ownerId,
    repo: principal.repo,
    w: principal.writeScope,
    r: principal.readScopes,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(`repo:${principal.repo}`)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secret);
  return { token, expiresAt: new Date(exp * 1000) };
}

export async function verifyCacheToken(token: string, secret: Uint8Array): Promise<Principal> {
  const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
  const { rid, oid, repo, w, r } = payload as Record<string, unknown>;
  if (
    typeof rid !== 'number' ||
    typeof oid !== 'number' ||
    typeof repo !== 'string' ||
    !(w === null || typeof w === 'string') ||
    !Array.isArray(r) ||
    !r.every((s) => typeof s === 'string')
  ) {
    throw new Error('malformed cache token');
  }
  return { repoId: rid, ownerId: oid, repo, writeScope: w, readScopes: r as string[] };
}

/** Fixed tokens for local development and benchmarks. Compared by hash, in constant time. */
export class StaticTokens {
  private readonly byDigest = new Map<string, Principal>();

  add(token: string, principal: Principal): void {
    this.byDigest.set(digest(token).toString('hex'), principal);
  }

  get size(): number {
    return this.byDigest.size;
  }

  lookup(token: string): Principal | null {
    const wanted = digest(token);
    for (const [hex, principal] of this.byDigest) {
      if (timingSafeEqual(Buffer.from(hex, 'hex'), wanted)) return principal;
    }
    return null;
  }
}

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export class Authenticator {
  constructor(
    private readonly secret: Uint8Array,
    private readonly staticTokens: StaticTokens = new StaticTokens(),
  ) {}

  /** Returns null for a missing or invalid token: the caller answers 401. */
  async authenticate(authorization: string | undefined): Promise<Principal | null> {
    if (!authorization) return null;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    if (!match) return null;
    const token = match[1]!;
    const fixed = this.staticTokens.lookup(token);
    if (fixed) return fixed;
    try {
      return await verifyCacheToken(token, this.secret);
    } catch {
      return null;
    }
  }
}
