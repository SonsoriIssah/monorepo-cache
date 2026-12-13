import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';

export interface GithubOidcClaims {
  repositoryId: number;
  repositoryOwnerId: number;
  /** "owner/name" */
  repository: string;
  ref: string;
  eventName: string;
  /** Target branch of a pull request; null otherwise. */
  baseRef: string | null;
  runId: string | null;
}

export class OidcError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

export interface GithubOidcVerifierOptions {
  issuer: string;
  audience: string;
  keys: JWTVerifyGetKey;
  /** Owners (users or orgs) whose repositories may use this cache. */
  allowedOwnerIds: ReadonlySet<number> | 'any';
}

export interface GithubOidcVerifier {
  verify(token: string): Promise<GithubOidcClaims>;
}

/** GitHub's JWKS, cached and refreshed by jose when an unknown key id appears. */
export function githubJwks(url = `${GITHUB_ACTIONS_ISSUER}/.well-known/jwks`): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(url), { cacheMaxAge: 10 * 60_000, cooldownDuration: 30_000 });
}

export function createGithubOidcVerifier(options: GithubOidcVerifierOptions): GithubOidcVerifier {
  return {
    async verify(token: string): Promise<GithubOidcClaims> {
      let payload: Record<string, unknown>;
      try {
        ({ payload } = await jwtVerify(token, options.keys, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ['RS256'],
          clockTolerance: 30,
        }));
      } catch (err) {
        throw new OidcError(401, `invalid GitHub OIDC token: ${(err as Error).message}`);
      }

      const repositoryId = numericClaim(payload, 'repository_id');
      const repositoryOwnerId = numericClaim(payload, 'repository_owner_id');
      const repository = stringClaim(payload, 'repository');
      const ref = stringClaim(payload, 'ref');
      const eventName = stringClaim(payload, 'event_name');
      const baseRef = typeof payload.base_ref === 'string' && payload.base_ref !== '' ? payload.base_ref : null;
      const runId = typeof payload.run_id === 'string' ? payload.run_id : null;

      if (options.allowedOwnerIds !== 'any' && !options.allowedOwnerIds.has(repositoryOwnerId)) {
        throw new OidcError(403, `repository owner ${repositoryOwnerId} is not allowed to use this cache`);
      }
      return { repositoryId, repositoryOwnerId, repository, ref, eventName, baseRef, runId };
    },
  };
}

function stringClaim(payload: Record<string, unknown>, name: string): string {
  const value = payload[name];
  if (typeof value !== 'string' || value === '') throw new OidcError(401, `OIDC token is missing the ${name} claim`);
  return value;
}

/** GitHub sends numeric ids as strings ("123456"). */
function numericClaim(payload: Record<string, unknown>, name: string): number {
  const value = stringClaim(payload, name);
  if (!/^\d{1,15}$/.test(value)) throw new OidcError(401, `OIDC claim ${name} is not a numeric id`);
  return Number(value);
}
