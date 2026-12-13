import { exec as execCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp, type TestApp } from '../helpers.js';

/**
 * Drives the real `turbo` and `nx` CLIs against a live server. Each tool gets a
 * two-package workspace (app depends on lib-a). Assertions are made on what the
 * server observed, not on CLI output wording, which changes between versions.
 */
const exec = promisify(execCallback);

const TURBO_VERSION = process.env.E2E_TURBO_VERSION ?? '2.11.14';
const NX_VERSION = process.env.E2E_NX_VERSION ?? '24.1.1';
const MAIN_TOKEN = 'e2e-main-token-0123456789';
const FEATURE_TOKEN = 'e2e-feature-token-0123456789';

let t: TestApp;
let baseUrl: string;
let work: string;

beforeAll(async () => {
  const repo = { repoId: 101, ownerId: 9, repo: 'acme/web' };
  t = await makeApp({
    env: {
      STATIC_TOKENS: JSON.stringify([
        { token: MAIN_TOKEN, ...repo, ref: 'refs/heads/main', eventName: 'push' },
        { token: FEATURE_TOKEN, ...repo, ref: 'refs/heads/feat/x', eventName: 'push' },
      ]),
    },
  });
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${(t.app.server.address() as { port: number }).port}`;
  work = await mkdtemp(join(tmpdir(), 'monorepo-cache-e2e-'));
});

afterAll(async () => {
  await t?.close();
  if (work) await rm(work, { recursive: true, force: true });
});

const BUILD_SCRIPT = (name: string) => `
const fs = require('fs');
const start = Date.now();
while (Date.now() - start < 700) {}
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/out.txt', '${name} built at ' + new Date().toISOString() + ' ' + Math.random());
console.log('${name}: built');
`;

async function writeWorkspace(dir: string, root: object, extraFiles: Record<string, string>): Promise<void> {
  await mkdir(join(dir, 'packages', 'lib-a'), { recursive: true });
  await mkdir(join(dir, 'packages', 'app'), { recursive: true });
  const files: Record<string, string> = {
    'package.json': JSON.stringify(root, null, 2),
    'packages/lib-a/package.json': JSON.stringify({ name: 'lib-a', version: '1.0.0', scripts: { build: 'node build.js' } }),
    'packages/lib-a/build.js': BUILD_SCRIPT('lib-a'),
    'packages/app/package.json': JSON.stringify({
      name: 'app',
      version: '1.0.0',
      dependencies: { 'lib-a': '*' },
      scripts: { build: 'node build.js' },
    }),
    'packages/app/build.js': BUILD_SCRIPT('app'),
    // Like any real repo: without this, an uncommitted workspace hashes .turbo logs and dist as task inputs.
    '.gitignore': 'node_modules\ndist\n.turbo\n.nx\n',
    ...extraFiles,
  };
  for (const [path, content] of Object.entries(files)) await writeFile(join(dir, path), content);
  await exec('git init -q', { cwd: dir });
  await exec('npm install --no-audit --no-fund', { cwd: dir });
}

async function wipeLocalState(dir: string, localCacheDirs: string[]): Promise<void> {
  for (const path of [...localCacheDirs, 'packages/lib-a/dist', 'packages/app/dist', 'node_modules/.cache']) {
    await rm(join(dir, path), { recursive: true, force: true });
  }
}

function serverEvents(tool: 'turbo' | 'nx', kind: 'hit' | 'miss' | 'put'): number {
  return t.meta.events.filter((e) => e.tool === tool && e.origin === 'server' && e.kind === kind).length;
}

async function settle(): Promise<void> {
  // Events are recorded fire-and-forget after the response.
  await new Promise((r) => setTimeout(r, 200));
}

describe('real turbo CLI', () => {
  it('uploads on a cold run, then serves a wiped run entirely from the remote cache', async () => {
    const dir = join(work, 'turbo');
    await writeWorkspace(
      dir,
      { name: 'turbo-e2e', private: true, packageManager: 'npm@10.0.0', workspaces: ['packages/*'], devDependencies: { turbo: TURBO_VERSION } },
      { 'turbo.json': JSON.stringify({ tasks: { build: { dependsOn: ['^build'], outputs: ['dist/**'] } } }) },
    );
    const env = (token: string) => ({
      ...process.env,
      TURBO_API: baseUrl,
      TURBO_TOKEN: token,
      TURBO_TEAM: 'acme',
      TURBO_TELEMETRY_DISABLED: '1',
      DO_NOT_TRACK: '1',
    });

    await exec('npx turbo run build', { cwd: dir, env: env(MAIN_TOKEN) });
    await settle();
    expect(serverEvents('turbo', 'put')).toBe(2);
    const built = await readFile(join(dir, 'packages/app/dist/out.txt'), 'utf8');

    await wipeLocalState(dir, ['.turbo']);
    const warm = await exec('npx turbo run build', { cwd: dir, env: env(MAIN_TOKEN) });
    await settle();
    expect(serverEvents('turbo', 'hit'), `${warm.stdout}${warm.stderr}`).toBe(2);
    expect(`${warm.stdout}${warm.stderr}`).toContain('FULL TURBO');
    // Byte-identical output restored from the server, not rebuilt.
    expect(await readFile(join(dir, 'packages/app/dist/out.txt'), 'utf8')).toBe(built);

    // A feature branch with unchanged code is served from main's scope.
    await wipeLocalState(dir, ['.turbo']);
    await exec('npx turbo run build', { cwd: dir, env: env(FEATURE_TOKEN) });
    await settle();
    expect(serverEvents('turbo', 'hit')).toBe(4);
    expect(serverEvents('turbo', 'put')).toBe(2);
  }, 600_000);
});

describe('real nx CLI', () => {
  it('uploads on a cold run, then serves a wiped run entirely from the remote cache', async () => {
    const dir = join(work, 'nx');
    await writeWorkspace(
      dir,
      { name: 'nx-e2e', private: true, workspaces: ['packages/*'], devDependencies: { nx: NX_VERSION } },
      {
        'nx.json': JSON.stringify({
          targetDefaults: { build: { cache: true, dependsOn: ['^build'], outputs: ['{projectRoot}/dist'] } },
        }),
      },
    );
    const env = (token: string) => ({
      ...process.env,
      NX_SELF_HOSTED_REMOTE_CACHE_SERVER: baseUrl,
      NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN: token,
      NX_DAEMON: 'false',
      NX_NO_CLOUD: 'true',
      NX_TUI: 'false',
      CI: 'true',
    });

    await exec('npx nx run-many -t build', { cwd: dir, env: env(MAIN_TOKEN) });
    await settle();
    expect(serverEvents('nx', 'miss')).toBe(2);
    expect(serverEvents('nx', 'put')).toBe(2);
    const built = await readFile(join(dir, 'packages/app/dist/out.txt'), 'utf8');

    await wipeLocalState(dir, ['.nx']);
    const warm = await exec('npx nx run-many -t build', { cwd: dir, env: env(MAIN_TOKEN) });
    await settle();
    expect(serverEvents('nx', 'hit'), `${warm.stdout}${warm.stderr}`).toBe(2);
    expect(await readFile(join(dir, 'packages/app/dist/out.txt'), 'utf8')).toBe(built);

    await wipeLocalState(dir, ['.nx']);
    await exec('npx nx run-many -t build', { cwd: dir, env: env(FEATURE_TOKEN) });
    await settle();
    expect(serverEvents('nx', 'hit')).toBe(4);
    expect(serverEvents('nx', 'put')).toBe(2);
  }, 600_000);
});
