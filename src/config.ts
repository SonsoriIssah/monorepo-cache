import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { GITHUB_ACTIONS_ISSUER } from './auth/oidc.js';

export interface StaticTokenSpec {
  token: string;
  repoId: number;
  ownerId: number;
  /** "owner/name" */
  repo: string;
  ref: string;
  eventName?: string;
  baseRef?: string;
}

export interface Config {
  host: string;
  port: number;
  /** Base URL clients use, without a trailing slash. Also the default OIDC audience. */
  publicUrl: string;
  dataDir: string;
  /** Unset = in-memory metadata (not durable, fine for tests and trials). */
  databaseUrl: string | null;
  tokenSecret: Uint8Array;
  tokenSecretGenerated: boolean;
  tokenTtlSeconds: number;
  oidc: {
    enabled: boolean;
    issuer: string;
    audience: string;
    jwksUrl: string;
    allowedOwnerIds: ReadonlySet<number> | 'any';
  };
  defaultBranch: string;
  defaultBranchOverrides: ReadonlyMap<string, string>;
  staticTokens: StaticTokenSpec[];
  maxArtifactBytes: number;
  logLevel: string;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = int(env.PORT, 8080, 'PORT');
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');

  let tokenSecret: Uint8Array;
  let tokenSecretGenerated = false;
  if (env.TOKEN_SECRET) {
    if (env.TOKEN_SECRET.length < 32) throw new ConfigError('TOKEN_SECRET must be at least 32 characters');
    tokenSecret = new TextEncoder().encode(env.TOKEN_SECRET);
  } else {
    // Tokens die with the process. Fine for a trial; set TOKEN_SECRET for anything real,
    // because a restart would turn every in-flight job's token into a 401 (fatal for Nx).
    tokenSecret = randomBytes(32);
    tokenSecretGenerated = true;
  }

  const owners = (env.ALLOWED_OWNER_IDS ?? '').trim();
  let allowedOwnerIds: ReadonlySet<number> | 'any' = new Set();
  if (owners === '*') {
    allowedOwnerIds = 'any';
  } else if (owners !== '') {
    allowedOwnerIds = new Set(
      owners.split(',').map((s) => {
        const id = Number(s.trim());
        if (!Number.isSafeInteger(id) || id <= 0) throw new ConfigError(`ALLOWED_OWNER_IDS: bad id "${s}"`);
        return id;
      }),
    );
  }
  const issuer = env.OIDC_ISSUER ?? GITHUB_ACTIONS_ISSUER;

  const overrides = new Map<string, string>();
  for (const pair of (env.DEFAULT_BRANCH_OVERRIDES ?? '').split(',').filter((s) => s.trim() !== '')) {
    const [repo, branch] = pair.split('=').map((s) => s.trim());
    if (!repo || !branch) throw new ConfigError(`DEFAULT_BRANCH_OVERRIDES: expected owner/repo=branch, got "${pair}"`);
    overrides.set(repo.toLowerCase(), branch);
  }

  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    publicUrl,
    dataDir: resolve(env.DATA_DIR ?? '.data'),
    databaseUrl: env.DATABASE_URL || null,
    tokenSecret,
    tokenSecretGenerated,
    tokenTtlSeconds: int(env.TOKEN_TTL_SECONDS, 6 * 60 * 60, 'TOKEN_TTL_SECONDS'),
    oidc: {
      enabled: allowedOwnerIds === 'any' || allowedOwnerIds.size > 0,
      issuer,
      audience: env.OIDC_AUDIENCE ?? publicUrl,
      jwksUrl: env.OIDC_JWKS_URL ?? `${issuer}/.well-known/jwks`,
      allowedOwnerIds,
    },
    defaultBranch: env.DEFAULT_BRANCH ?? 'main',
    defaultBranchOverrides: overrides,
    staticTokens: parseStaticTokens(env.STATIC_TOKENS),
    maxArtifactBytes: int(env.MAX_ARTIFACT_BYTES, 2 * 1024 ** 3, 'MAX_ARTIFACT_BYTES'),
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}

export function defaultBranchFor(config: Pick<Config, 'defaultBranch' | 'defaultBranchOverrides'>, repo: string): string {
  return config.defaultBranchOverrides.get(repo.toLowerCase()) ?? config.defaultBranch;
}

function parseStaticTokens(raw: string | undefined): StaticTokenSpec[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError('STATIC_TOKENS must be a JSON array');
  }
  if (!Array.isArray(parsed)) throw new ConfigError('STATIC_TOKENS must be a JSON array');
  return parsed.map((item, i) => {
    const t = item as Partial<StaticTokenSpec>;
    if (
      typeof t.token !== 'string' ||
      t.token.length < 16 ||
      typeof t.repoId !== 'number' ||
      typeof t.ownerId !== 'number' ||
      typeof t.repo !== 'string' ||
      typeof t.ref !== 'string'
    ) {
      throw new ConfigError(`STATIC_TOKENS[${i}] needs token (16+ chars), repoId, ownerId, repo and ref`);
    }
    return t as StaticTokenSpec;
  });
}

function int(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive integer`);
  return value;
}
