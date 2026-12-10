import { execFileSync } from 'node:child_process'

const eventRefFetchTimeoutMs = 20_000

/** The fields the changed-path selectors read: a GitHub pull request event or a push event. */
export interface ChangedPathsEvent {
  readonly pull_request?: {
    readonly base?: { readonly sha?: unknown }
    readonly head?: { readonly sha?: unknown }
  }
  readonly before?: unknown
  readonly after?: unknown
}

function isFullGitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0{40}$/.test(value)
}

function gitText(args: readonly string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

function hasCommit(sha: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function ensureEventCommitsAvailable(shas: readonly string[]): void {
  const missing = [...new Set(shas)].filter((sha) => !hasCommit(sha))
  if (!missing.length) return
  // Fetch only validated immutable objects, never a moving branch. Two levels
  // retain a synthetic merge's parents and a direct child's base. Longer
  // missing ancestry is not guessed: the caller must run its full lane.
  execFileSync('git', ['fetch', '--no-tags', '--depth=2', 'origin', ...missing], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: 'ignore',
    timeout: eventRefFetchTimeoutMs,
  })
  if (missing.some((sha) => !hasCommit(sha))) throw new Error('Missing immutable event commits')
}

function diffPaths(before: string, after: string): string[] {
  // Do not trim: a Git path can end in whitespace or contain a newline.
  // Disabling rename detection preserves the removed path as a lane input.
  return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', before, after, '--'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .split('\0')
    .filter(Boolean)
}

export function pullRequestChangedPaths(
  event: ChangedPathsEvent,
  mergeSha: string | undefined = process.env['GITHUB_SHA'],
  { includeHead = false }: { includeHead?: boolean } = {}
): string[] {
  const base = event.pull_request?.base?.sha
  const head = event.pull_request?.head?.sha
  if (!isFullGitSha(base) || !isFullGitSha(head) || (mergeSha && !isFullGitSha(mergeSha))) {
    throw new Error('Missing or invalid immutable pull request refs')
  }
  ensureEventCommitsAvailable([base, head, ...(mergeSha ? [mergeSha] : [])])
  if (mergeSha) {
    // pull_request jobs test GitHub's synthetic merge. Bind it to BOTH event
    // parents before comparing with its base, so an unrelated/stale checkout
    // cannot turn a required lane into a successful skip. cat-file retains
    // parent headers even in a shallow checkout.
    const parents = gitText(['cat-file', '-p', mergeSha])
      .split('\n\n', 1)[0]
      .split('\n')
      .filter((line) => line.startsWith('parent '))
      .map((line) => line.slice(7))
    if (parents.length !== 2 || parents[0] !== base || parents[1] !== head) {
      throw new Error('Synthetic merge does not match the immutable event parents')
    }
    const mergedPaths = diffPaths(base, mergeSha)
    // Some qualification jobs execute the exact topic head, not the merge.
    // Main can independently contain the topic's edit plus a needed fix that
    // head lacks. Keep those exact-tree differences even when merging adds
    // only docs. This deliberately retains conservative behind-main work.
    return includeHead ? [...new Set([...mergedPaths, ...diffPaths(base, head)])] : mergedPaths
  }
  // Local complete checkouts may not have a synthetic merge. Compare the
  // topic's changes from its unique merge base, not base-tip against head:
  // the latter wrongly includes unrelated main changes on behind-main PRs.
  const bases = gitText(['merge-base', '--all', base, head]).split('\n')
  if (bases.length !== 1 || !isFullGitSha(bases[0])) throw new Error('Ambiguous merge base')
  const topicPaths = diffPaths(bases[0], head)
  return includeHead ? [...new Set([...topicPaths, ...diffPaths(base, head)])] : topicPaths
}

export function pushChangedPaths(event: ChangedPathsEvent): string[] {
  if (!isFullGitSha(event.before) || !isFullGitSha(event.after)) {
    throw new Error('Missing or invalid immutable push refs')
  }
  ensureEventCommitsAvailable([event.before, event.after])
  return diffPaths(event.before, event.after)
}

/**
 * The paths a GitLab merge request pipeline changes: the source head compared with the merge
 * request's diff base (the merge base GitLab records with the target branch). Both must be full
 * commit ids; anything else throws, so the caller runs its full lane.
 */
export function mergeRequestChangedPaths(
  env: Readonly<Record<string, string | undefined>> = process.env
): string[] {
  const base = env['CI_MERGE_REQUEST_DIFF_BASE_SHA']
  const head = env['CI_COMMIT_SHA']
  return pullRequestChangedPaths({ pull_request: { base: { sha: base }, head: { sha: head } } }, '')
}
