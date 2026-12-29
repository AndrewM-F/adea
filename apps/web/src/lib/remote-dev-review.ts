// Review of a remote Dev session's work (adea#407): its changed files, one file's diff or source,
// commit, push and the pull or merge request. Every step is the owning machine's own operation,
// fenced there on the checkout's generation and the commit this browser read. Git and the forge
// answer with that machine's own sign-in; no token reaches this page. Merging, discarding and
// editing files stay on the machine.
import type {
  DevError,
  DiffHunk,
  GitCommit,
  GitHubCheck,
  GitHubPullRequestSummary,
  GitHubRepository,
  GitStatus,
  GitStatusEntry,
  RuntimeEvent,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import type { RuntimeEventHistoryPage } from '@adea-ai/types/dev-runtime-history'

import {
  askAll,
  askRemote,
  peerLink,
  RemoteDevError,
  type RemoteDevMachine,
  type RemoteDevSession,
} from './remote-dev'

type Machine = Pick<RemoteDevMachine, 'machineId' | 'name'>
type Checkout = Readonly<{ id: string; generation: number }>

/** Changed files one read lists. */
const STATUS_LIMIT = 500
/** Diff hunks one file shows; the rest stays on the machine. */
const FILE_HUNKS = 200
/** Hunks counted for the summary line. */
const TOTAL_HUNKS = 500
/** The bytes of a source file shown (the machine sends at most 96 KB at once). */
const SOURCE_BYTES = 96 * 1024

export type RemoteChange = Readonly<{
  path: string
  entry: GitStatusEntry
  kind: 'added' | 'deleted' | 'modified' | 'renamed' | 'conflicted'
  staged: boolean
  /** Lines added and removed, once the diff was read; absent for a new file. */
  additions?: number
  deletions?: number
}>

export type RemoteChanges = Readonly<{
  checkout: Checkout
  repoId: string
  branch?: string
  /** The branch a pull request would go into, when the checkout records one. */
  baseBranch?: string
  status: GitStatus
  files: readonly RemoteChange[]
  additions: number
  deletions: number
}>

const shortRef = (ref: string | undefined) => ref?.replace(/^refs\/(heads|remotes\/[^/]+)\//, '')
const SHA = /^[0-9a-f]{40,64}$/

function changeKind(entry: GitStatusEntry): RemoteChange['kind'] {
  const letters = `${entry.staged}${entry.unstaged}`
  if (/U/.test(letters)) return 'conflicted'
  if (entry.untracked || /A/.test(entry.staged)) return 'added'
  if (/D/.test(letters)) return 'deleted'
  if (/R/.test(letters)) return 'renamed'
  return 'modified'
}

/** A status letter that means something is in the index; Git writes `.` or a space for nothing. */
const isStaged = (entry: GitStatusEntry) => !entry.untracked && /[^ .?]/.test(entry.staged)

/** The changed files with their line counts, conflicts first and then by path. */
export function remoteChanges(
  entries: readonly GitStatusEntry[],
  hunks: readonly DiffHunk[]
): RemoteChange[] {
  const counts = new Map<string, { additions: number; deletions: number }>()
  for (const hunk of hunks) {
    const path = hunk.path.relativePath
    const count = counts.get(path) ?? { additions: 0, deletions: 0 }
    for (const line of hunk.lines) {
      if (line.kind === 'add') count.additions += 1
      else if (line.kind === 'delete') count.deletions += 1
    }
    counts.set(path, count)
  }
  return entries
    .map((entry): RemoteChange => {
      const path = entry.path.relativePath
      return { path, entry, kind: changeKind(entry), staged: isStaged(entry), ...counts.get(path) }
    })
    .toSorted(
      (left, right) =>
        Number(right.kind === 'conflicted') - Number(left.kind === 'conflicted') ||
        left.path.localeCompare(right.path)
    )
}

async function sessionCheckout(
  workspaceId: string,
  machine: Machine,
  session: Pick<RemoteDevSession, 'worktreeId'>
) {
  const link = await peerLink(workspaceId)
  const items = await askAll<Worktree>(link, machine, 'dev.worktree.list')
  const tree = items.find((item) => item.id === session.worktreeId)
  if (!tree) throw new RemoteDevError('The session’s checkout is gone.')
  return { link, tree }
}

const worktreeResource = (checkout: Checkout) => ({
  kind: 'worktree',
  id: checkout.id,
  generation: checkout.generation,
})

/** The uncommitted changes in a session's checkout, with line counts. */
export async function readRemoteChanges(
  workspaceId: string,
  machine: Machine,
  session: Pick<RemoteDevSession, 'worktreeId'>
): Promise<RemoteChanges> {
  const { link, tree } = await sessionCheckout(workspaceId, machine, session)
  const checkout = { id: tree.id, generation: tree.generation }
  const resource = worktreeResource(checkout)
  const diff = (mode: 'worktree' | 'staged') =>
    askRemote<{ items: readonly DiffHunk[] }>(link, machine, {
      v: 1,
      operation: 'dev.git.diff',
      body: { worktreeId: tree.id, mode, limit: TOTAL_HUNKS },
      resource,
    }).then(
      (page) => page.items,
      // Counts are a help, never a gate: a diff too large to send leaves them out.
      () => [] as readonly DiffHunk[]
    )
  const [status, unstaged, staged] = await Promise.all([
    askRemote<GitStatus>(link, machine, {
      v: 1,
      operation: 'dev.git.status',
      body: { worktreeId: tree.id, limit: STATUS_LIMIT },
      resource,
    }),
    diff('worktree'),
    diff('staged'),
  ])
  const files = remoteChanges(status.entries, [...unstaged, ...staged])
  const branch = shortRef(status.headRef ?? tree.branchRef ?? tree.headRef)
  const base = shortRef(tree.baseRef)
  return {
    checkout,
    repoId: tree.repoId,
    ...(branch ? { branch } : {}),
    ...(base && !SHA.test(base) && base !== branch ? { baseBranch: base } : {}),
    status,
    files,
    additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
  }
}

/** One changed file's hunks: what is staged, then what is not; of a very large change, the first. */
export async function readRemoteFileDiff(
  workspaceId: string,
  machine: Machine,
  changes: Pick<RemoteChanges, 'checkout'>,
  file: Pick<RemoteChange, 'entry'>
): Promise<readonly DiffHunk[]> {
  const link = await peerLink(workspaceId)
  const read = async (mode: 'staged' | 'worktree'): Promise<readonly DiffHunk[]> => {
    // The machine refuses an answer over its size limit whole, so a large change (a lockfile) is
    // asked for in fewer hunks.
    for (let limit = FILE_HUNKS; limit >= 1; limit = Math.floor(limit / 4)) {
      try {
        const page = await askRemote<{ items: readonly DiffHunk[] }>(link, machine, {
          v: 1,
          operation: 'dev.git.diff',
          body: { worktreeId: changes.checkout.id, mode, path: file.entry.path, limit },
          resource: worktreeResource(changes.checkout),
        })
        return page.items
      } catch (error) {
        // One that may be tried again as it is comes from a busy machine, not from a large change.
        const refusal = error instanceof RemoteDevError ? (error.detail as Partial<DevError>) : {}
        if (refusal?.code !== 'limit_exceeded' || refusal.retryable) throw error
      }
    }
    throw new RemoteDevError(
      `This change is too large to show here. Look at it on ${machine.name}.`
    )
  }
  return (await Promise.all([read('staged'), read('worktree')])).flat()
}

export type RemoteSource = Readonly<{ text: string; truncated: boolean }>

/** The start of one file in the checkout, as text; binary content is refused, never drawn. */
export async function readRemoteSource(
  workspaceId: string,
  machine: Machine,
  changes: Pick<RemoteChanges, 'checkout'>,
  file: Pick<RemoteChange, 'entry' | 'path'>
): Promise<RemoteSource> {
  const link = await peerLink(workspaceId)
  const value = await askRemote<{ bytes: string; eof?: boolean }>(link, machine, {
    v: 1,
    operation: 'dev.files.read',
    body: { worktreeId: changes.checkout.id, path: file.entry.path, length: SOURCE_BYTES },
    resource: {
      kind: 'workspace_root',
      id: changes.checkout.id,
      generation: changes.checkout.generation,
    },
  })
  return remoteSource(value)
}

/** A file window from the machine as text. */
export function remoteSource(value: { bytes: string; eof?: boolean }): RemoteSource {
  const bytes = Uint8Array.from(atob(value.bytes), (char) => char.charCodeAt(0))
  if (bytes.includes(0)) throw new RemoteDevError('This file is not text.')
  return {
    text: new TextDecoder().decode(bytes),
    truncated: value.eof === undefined ? bytes.byteLength >= SOURCE_BYTES : !value.eof,
  }
}

/**
 * Commits the files the person chose, exactly as they read them. The index must hold nothing else:
 * files staged on the machine and not chosen here are refused, not swept in. The commit names the
 * index and branch read back after the stage, so work that moved on meanwhile is never committed.
 */
export async function commitRemoteChanges(
  workspaceId: string,
  machine: Machine,
  changes: RemoteChanges,
  files: readonly RemoteChange[],
  message: string
): Promise<GitCommit> {
  if (changes.status.entries.length >= STATUS_LIMIT)
    throw new RemoteDevError(
      `Too many files changed to commit from here. Commit on ${machine.name}.`
    )
  const chosen = new Set(files.map((file) => file.path))
  const other = changes.files.find((file) => file.staged && !chosen.has(file.path))
  if (other)
    throw new RemoteDevError(`${other.path} is already staged on ${machine.name}. Include it too.`)
  const link = await peerLink(workspaceId)
  const resource = worktreeResource(changes.checkout)
  await askRemote<GitStatus>(link, machine, {
    v: 1,
    operation: 'dev.git.stage',
    body: { worktreeId: changes.checkout.id, paths: files.map((file) => file.entry.path) },
    resource,
  })
  // The stage's own reply names only a few files, so the whole index is read before it is committed.
  const staged = await askRemote<GitStatus>(link, machine, {
    v: 1,
    operation: 'dev.git.status',
    body: { worktreeId: changes.checkout.id, limit: STATUS_LIMIT },
    resource,
  })
  if (
    staged.headSha !== changes.status.headSha ||
    staged.headRef !== changes.status.headRef ||
    staged.entries.length >= STATUS_LIMIT ||
    staged.entries.some((entry) => isStaged(entry) && !chosen.has(entry.path.relativePath))
  )
    throw new RemoteDevError('The checkout changed since this was read. Look again.', {
      code: 'stale_version',
    })
  return askRemote<GitCommit>(link, machine, {
    v: 1,
    operation: 'dev.git.commit',
    body: {
      worktreeId: changes.checkout.id,
      message,
      expectedIndexSha: staged.indexSha,
      expectedHeadSha: staged.headSha ?? 'unborn',
      expectedHeadRef: staged.headRef ?? '',
    },
    resource,
  })
}

/** Pages of 50 open requests looked through for the branch's own. */
const OPEN_REQUEST_PAGES = 6

export type RemoteForge = 'github' | 'gitlab'

export type RemoteReview = Readonly<{
  forge: RemoteForge
  defaultBranch: string
  /** The branch's open request, else the latest one. */
  request?: GitHubPullRequestSummary
  checks: readonly GitHubCheck[]
}>

const repoResource = (repoId: string) => ({ kind: 'repository', id: repoId, generation: 0 })

/**
 * A refusal that says the remote is simply not this forge's, so the other one is asked. Source
 * control on the machine reads the same refusals the same way (`isRemoteElsewhere`).
 */
export function remoteIsElsewhere(error: unknown): boolean {
  if (!(error instanceof RemoteDevError)) return false
  if (error.code === 'remote_host_untrusted' || error.code === 'unsupported_capability') return true
  return (
    (error.code === 'invalid_state' || error.code === 'identity_mismatch') &&
    /\bremote\b/i.test(error.message)
  )
}

/** The branch's pull or merge request and its checks; undefined when the remote is neither forge. */
export async function readRemoteReview(
  workspaceId: string,
  machine: Machine,
  changes: Pick<RemoteChanges, 'repoId' | 'branch'>
): Promise<RemoteReview | undefined> {
  const link = await peerLink(workspaceId)
  const resource = repoResource(changes.repoId)
  let found: { forge: RemoteForge; repository: GitHubRepository } | undefined
  for (const forge of ['github', 'gitlab'] as const) {
    try {
      const repository = await askRemote<GitHubRepository>(link, machine, {
        v: 1,
        operation: `dev.${forge}.repository`,
        body: { repoId: changes.repoId },
        resource,
      })
      found = { forge, repository }
      break
    } catch (error) {
      if (!remoteIsElsewhere(error)) throw error
    }
  }
  if (!found) return undefined
  const { forge, repository } = found
  const list = async (state: 'open' | 'merged') => {
    let cursor: string | undefined
    // A busy repository has more open requests than one page holds; merged ones never end.
    for (let page = 0; page < (state === 'open' ? OPEN_REQUEST_PAGES : 1); page += 1) {
      const read = await askRemote<{
        items: readonly GitHubPullRequestSummary[]
        nextCursor?: string
      }>(link, machine, {
        v: 1,
        operation: `dev.${forge}.pullRequestSummaries`,
        body: { repoId: changes.repoId, state, limit: 50, ...(cursor ? { cursor } : {}) },
        resource,
      })
      const request = read.items.find(
        (item) => item.headRef === changes.branch && !item.crossRepository
      )
      cursor = read.nextCursor
      if (request || !cursor) return request
    }
    return undefined
  }
  const request =
    changes.branch && changes.branch !== repository.defaultBranch
      ? ((await list('open')) ?? (await list('merged')))
      : undefined
  const checks = request
    ? (
        await askRemote<{ items: readonly GitHubCheck[] }>(link, machine, {
          v: 1,
          operation: `dev.${forge}.checks`,
          body: { pullRequestId: request.id, limit: 100 },
          resource: { kind: 'pull_request', id: request.id, generation: 0 },
        })
      ).items
    : []
  return {
    forge,
    defaultBranch: repository.defaultBranch,
    ...(request ? { request } : {}),
    checks,
  }
}

/**
 * Pushes the checkout's branch at the commit this page read. The machine plans the push first and
 * names what blocks it; the confirmation carries that plan's digest, so nothing else is pushed.
 */
export async function pushRemoteBranch(
  workspaceId: string,
  machine: Machine,
  changes: Pick<RemoteChanges, 'checkout' | 'repoId' | 'status'>,
  forge: RemoteForge | undefined
): Promise<void> {
  const { headRef, headSha } = changes.status
  if (!headRef || !headSha) throw new RemoteDevError('This checkout is not on a branch.')
  const link = await peerLink(workspaceId)
  // GitHub pushes through its provider; every other remote is a plain push to origin.
  const github = forge === 'github'
  const resource = github ? repoResource(changes.repoId) : worktreeResource(changes.checkout)
  const plan = await askRemote<{
    id: string
    digest: string
    blockers: readonly Readonly<{ message: string }>[]
  }>(link, machine, {
    v: 1,
    operation: github ? 'dev.github.pushPlan' : 'dev.git.pushPlan',
    body: {
      ...(github ? { repoId: changes.repoId } : {}),
      worktreeId: changes.checkout.id,
      ref: headRef,
      expectedLocalSha: headSha,
    },
    resource,
  })
  if (plan.blockers.length > 0)
    throw new RemoteDevError(plan.blockers.map((blocker) => blocker.message).join(' '))
  await askRemote(link, machine, {
    v: 1,
    operation: github ? 'dev.github.pushCommit' : 'dev.git.pushCommit',
    body: { planId: plan.id, planDigest: plan.digest },
    resource,
  })
}

/** Pushes the branch and opens its draft pull or merge request. */
export async function openRemoteRequest(
  workspaceId: string,
  machine: Machine,
  changes: RemoteChanges,
  review: Pick<RemoteReview, 'forge' | 'defaultBranch'>,
  title: string
): Promise<Readonly<{ number: number; url?: string }>> {
  const headRef = shortRef(changes.status.headRef)
  if (!headRef) throw new RemoteDevError('This checkout is not on a branch.')
  await pushRemoteBranch(workspaceId, machine, changes, review.forge)
  const link = await peerLink(workspaceId)
  return askRemote(link, machine, {
    v: 1,
    operation: `dev.${review.forge}.createPullRequest`,
    body: {
      repoId: changes.repoId,
      headRef,
      baseRef: changes.baseBranch ?? review.defaultBranch,
      title,
      body: '',
      draft: true,
    },
    resource: repoResource(changes.repoId),
  })
}

/** Events in one page of a conversation, and in the first page read to catch up with one. */
const HISTORY_PAGE = 200
const CATCH_UP_FIRST = 20

/** A page of the session's stored conversation, newest page first; older pages by cursor. */
export async function readRemoteHistory(
  workspaceId: string,
  machine: Machine,
  session: Pick<RemoteDevSession, 'id' | 'generation'>,
  cursor?: string,
  limit = HISTORY_PAGE
): Promise<RuntimeEventHistoryPage> {
  const link = await peerLink(workspaceId)
  const { decodeRuntimeEventHistoryPage } = await import('@adea-ai/types/dev-runtime-history')
  const page = decodeRuntimeEventHistoryPage(
    await askRemote<unknown>(link, machine, {
      v: 1,
      operation: 'dev.session.history',
      body: {
        runtimeSessionId: session.id,
        expectedGeneration: session.generation,
        limit,
        ...(cursor ? { cursor } : {}),
      },
      resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
    })
  )
  if (page.runtimeSessionId !== session.id)
    throw new RemoteDevError('The machine answered for another session.')
  return page
}

/** Two reads of one session's events as one list: each event once, in the machine's order. */
export function mergeRemoteEvents(
  earlier: readonly RuntimeEvent[],
  later: readonly RuntimeEvent[]
): readonly RuntimeEvent[] {
  if (earlier.length === 0) return later
  const bySeq = new Map(earlier.map((event) => [event.seq, event]))
  const known = bySeq.size
  for (const event of later) if (!bySeq.has(event.seq)) bySeq.set(event.seq, event)
  if (bySeq.size === known) return earlier
  return [...bySeq.values()].toSorted((left, right) => Number(left.seq) - Number(right.seq))
}

/** Pages read to catch up with a conversation before it is shown from its newest page instead. */
const CATCH_UP_PAGES = 5

/**
 * A conversation already shown, with what it said since. More than one page may have passed while
 * the phone was locked, so pages are read back until they reach what is shown. When they do not,
 * the newest ones replace it, with the cursor of the page before them.
 */
export async function catchUpRemoteEvents(
  shown: readonly RuntimeEvent[],
  read: (cursor?: string, limit?: number) => Promise<RuntimeEventHistoryPage>
): Promise<Readonly<{ events: readonly RuntimeEvent[]; restarted?: { older?: string } }>> {
  const newest = shown.at(-1)
  const reaches = (events: readonly RuntimeEvent[]) =>
    newest !== undefined && (!events[0] || Number(events[0].seq) <= Number(newest.seq) + 1)
  // An open chat asks every few seconds and mostly finds little or nothing new. A page's cursor
  // only goes on in pages of its own size, so when this one falls short the reading starts anew.
  if (newest) {
    const { items } = await read(undefined, CATCH_UP_FIRST)
    if (reaches(items)) return { events: mergeRemoteEvents(shown, items) }
  }
  let events: readonly RuntimeEvent[] = []
  let older: string | undefined
  for (let count = 0; count < CATCH_UP_PAGES; count += 1) {
    const page = await read(older, HISTORY_PAGE)
    events = mergeRemoteEvents(page.items, events)
    older = page.nextCursor
    if (reaches(events)) return { events: mergeRemoteEvents(shown, events) }
    if (!newest || !older) break
  }
  return { events, restarted: older ? { older } : {} }
}

/** One hunk as unified diff text, for the shared diff view. */
export function diffHunkText(hunk: DiffHunk): string {
  const marks = { add: '+', delete: '-', context: ' ' } as const
  return [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines.map((line) => `${marks[line.kind]}${line.text}`),
  ].join('\n')
}
