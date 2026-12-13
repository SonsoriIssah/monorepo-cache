/**
 * Cache scoping, modelled on GitHub Actions' own cache isolation: a job writes only
 * to its own ref, and reads its own ref first, then its PR base branch, then the
 * default branch. A feature branch or pull request can therefore read `main`'s
 * artifacts but can never write one that `main` will later download.
 */

export interface Principal {
  repoId: number;
  ownerId: number;
  /** "owner/name" */
  repo: string;
  /** null = read-only token */
  writeScope: string | null;
  /** Tried in order on every read. */
  readScopes: string[];
}

export interface ScopeInput {
  ref: string;
  eventName?: string | null;
  baseRef?: string | null;
}

export class ScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeError';
  }
}

/**
 * These events run with the base branch's ref but are commonly used to build or test
 * code from a pull request, so letting them write would put PR output into the
 * default branch's namespace. They get read-only tokens.
 */
const READ_ONLY_EVENTS = new Set(['pull_request_target', 'workflow_run']);

const REF_RE = /^refs\/(heads|tags|pull)\/[A-Za-z0-9._\/+-]+$/;

export function normalizeRef(ref: string): string {
  return ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
}

function checkRef(ref: string): string {
  const normalized = normalizeRef(ref.trim());
  if (!REF_RE.test(normalized) || normalized.includes('..') || normalized.endsWith('/')) {
    throw new ScopeError(`unsupported ref: ${ref}`);
  }
  return normalized;
}

export function computeScopes(input: ScopeInput, defaultBranch: string): Pick<Principal, 'writeScope' | 'readScopes'> {
  const ref = checkRef(input.ref);
  const read = [ref];
  if (input.baseRef) read.push(checkRef(input.baseRef));
  read.push(checkRef(defaultBranch));
  const readOnly = input.eventName ? READ_ONLY_EVENTS.has(input.eventName) : false;
  return { writeScope: readOnly ? null : ref, readScopes: [...new Set(read)] };
}
