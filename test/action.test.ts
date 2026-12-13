import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGithubOidcVerifier, GITHUB_ACTIONS_ISSUER } from '../src/auth/oidc.js';
import { makeApp, type TestApp } from './helpers.js';

/**
 * Runs the action's real script against a fake GitHub OIDC token endpoint and a live
 * cache server, then checks the exported variables actually work.
 */
const execFile = promisify(execFileCallback);
const SCRIPT = resolve('action/connect.sh').replace(/\\/g, '/');
const AUDIENCE = 'https://cache.test';
const REQUEST_TOKEN = 'runtime-request-token';

let t: TestApp;
let serverUrl: string;
let tokenEndpoint: string;
let fakeGithub: Server;
let work: string;
let ownerId = '9';

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const oidc = createGithubOidcVerifier({
    issuer: GITHUB_ACTIONS_ISSUER,
    audience: AUDIENCE,
    keys: createLocalJWKSet({ keys: [jwk] }),
    allowedOwnerIds: new Set([9]),
  });
  t = await makeApp({ oidc });
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  serverUrl = `http://127.0.0.1:${(t.app.server.address() as { port: number }).port}`;

  // Mimics the Actions runtime's token endpoint: bearer auth, audience in the query string.
  fakeGithub = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.headers.authorization !== `bearer ${REQUEST_TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    const jwt = await new SignJWT({
      repository: 'acme/web',
      repository_id: '101',
      repository_owner_id: ownerId,
      ref: 'refs/heads/feat/action',
      event_name: 'push',
      base_ref: '',
      run_id: '1',
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(GITHUB_ACTIONS_ISSUER)
      .setAudience(url.searchParams.get('audience') ?? '')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ count: 1, value: jwt }));
  });
  await new Promise<void>((r) => fakeGithub.listen(0, '127.0.0.1', r));
  tokenEndpoint = `http://127.0.0.1:${(fakeGithub.address() as { port: number }).port}/token?api-version=2.0`;
  work = await mkdtemp(join(tmpdir(), 'monorepo-cache-action-'));
});

afterAll(async () => {
  await t?.close();
  await new Promise((r) => fakeGithub?.close(r));
  if (work) await rm(work, { recursive: true, force: true });
});

let run = 0;
async function runAction(inputs: Record<string, string>, runtime: Record<string, string | undefined> = {}) {
  run++;
  const envFile = join(work, `env-${run}`).replace(/\\/g, '/');
  const outputFile = join(work, `output-${run}`).replace(/\\/g, '/');
  const env: Record<string, string | undefined> = {
    ...process.env,
    GITHUB_ENV: envFile,
    GITHUB_OUTPUT: outputFile,
    GITHUB_REPOSITORY_OWNER: 'acme',
    ACTIONS_ID_TOKEN_REQUEST_URL: tokenEndpoint,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
    INPUT_AUDIENCE: AUDIENCE,
    ...inputs,
    ...runtime,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  let code = 0;
  let stdout = '';
  try {
    ({ stdout } = await execFile('bash', [SCRIPT], { env }));
  } catch (err) {
    const failure = err as { code: number; stdout: string };
    code = failure.code;
    stdout = failure.stdout;
  }
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  const exported = Object.fromEntries(
    (await read(envFile))
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { code, stdout, exported, outputs: await read(outputFile) };
}

describe('GitHub Action', () => {
  it('exchanges the job token and exports working Turborepo and Nx settings', async () => {
    const result = await runAction({ INPUT_SERVER_URL: `${serverUrl}/` });
    expect(result.code).toBe(0);
    expect(result.outputs).toContain('connected=true');
    expect(Object.keys(result.exported).sort()).toEqual([
      'NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN',
      'NX_SELF_HOSTED_REMOTE_CACHE_SERVER',
      'TURBO_API',
      'TURBO_TEAM',
      'TURBO_TOKEN',
    ]);
    expect(result.exported.TURBO_API).toBe(serverUrl);
    expect(result.exported.TURBO_TEAM).toBe('acme');
    expect(result.exported.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN).toBe(result.exported.TURBO_TOKEN);
    // Both tokens are masked in the log before anything else could print them.
    expect(result.stdout.match(/::add-mask::/g)).toHaveLength(2);
    expect(result.stdout).toContain(`::add-mask::${result.exported.TURBO_TOKEN}`);
    expect(result.stdout).toContain('uploads go to refs/heads/feat/action');

    const stats = await fetch(`${serverUrl}/api/stats`, {
      headers: { authorization: `Bearer ${result.exported.TURBO_TOKEN}` },
    });
    expect(stats.status).toBe(200);
    expect(await stats.json()).toMatchObject({ repository: 'acme/web', writeScope: 'refs/heads/feat/action' });
  });

  it('exports only what is asked for', async () => {
    const result = await runAction({ INPUT_SERVER_URL: serverUrl, INPUT_NX: 'false' });
    expect(Object.keys(result.exported).sort()).toEqual(['TURBO_API', 'TURBO_TEAM', 'TURBO_TOKEN']);
  });

  it('warns and carries on when the job has no id-token permission', async () => {
    const result = await runAction({ INPUT_SERVER_URL: serverUrl }, { ACTIONS_ID_TOKEN_REQUEST_URL: undefined });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('::warning');
    expect(result.stdout).toContain('id-token: write');
    expect(result.exported).toEqual({});
    expect(result.outputs).toContain('connected=false');
  });

  it('warns and carries on when the server is down', async () => {
    const result = await runAction({ INPUT_SERVER_URL: 'http://127.0.0.1:1' });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/::warning.*Could not reach/);
    expect(result.exported).toEqual({});
  });

  it('reports a refused exchange with its status', async () => {
    ownerId = '31337';
    try {
      const result = await runAction({ INPUT_SERVER_URL: serverUrl });
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/::warning.*HTTP 403.*owner_not_allowed/);
      expect(result.exported).toEqual({});
    } finally {
      ownerId = '9';
    }
  });

  it('fails the step only when fail-on-error is set', async () => {
    const result = await runAction({ INPUT_SERVER_URL: 'http://127.0.0.1:1', INPUT_FAIL_ON_ERROR: 'true' });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('::error');
  });
});
