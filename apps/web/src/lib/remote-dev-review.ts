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

const UTF8 = new TextDecoder()
const DIFF_MARKS: Record<string, string> = { add: '+', delete: '-', context: ' ' }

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
  const { staged, unstaged } = entry
  if (staged.includes('U') || unstaged.includes('U')) return 'conflicted'
  if (entry.untracked || staged.includes('A')) return 'added'
  if (staged.includes('D') || unstaged.includes('D')) return 'deleted'
  if (staged.includes('R') || unstaged.includes('R')) return 'renamed'
  return 'modified'
}

/** A status letter that means something is in the index; Git writes `.` or a space for nothing. */
const isStaged = (entry: GitStatusEntry) => {
  if (entry.untracked) return false
  const { staged } = entry
  for (let index = 0; index < staged.length; index += 1) {
    const code = staged.charCodeAt(index)
    if (code !== 32 && code !== 46 && code !== 63) return true
  }
  return false
}

function hasUnchosenStaged(
  entries: readonly GitStatusEntry[],
  chosen: ReadonlySet<string>
): boolean {
  const count = entries.length
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index]!
    if (isStaged(entry) && !chosen.has(entry.path.relativePath)) return true
  }
  return false
}

type ChangeCounts = { additions: number; deletions: number }

function countHunks(counts: Map<string, ChangeCounts>, hunks: readonly DiffHunk[]): void {
  const hunkCount = hunks.length
  for (let hunkIndex = 0; hunkIndex < hunkCount; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!
    const path = hunk.path.relativePath
    const lines = hunk.lines
    const lineCount = lines.length
    let adds = 0
    let dels = 0
    for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
      const kind = lines[lineIndex]!.kind
      if (kind === 'add') adds += 1
      else if (kind === 'delete') dels += 1
    }
    let count = counts.get(path)
    if (!count) {
      count = { additions: adds, deletions: dels }
      counts.set(path, count)
    } else {
      count.additions += adds
      count.deletions += dels
    }
  }
}

function compareChanges(left: RemoteChange, right: RemoteChange): number {
  if (left.kind === 'conflicted')
    return right.kind === 'conflicted' ? left.path.localeCompare(right.path) : -1
  if (right.kind === 'conflicted') return 1
  return left.path.localeCompare(right.path)
}

function projectChanges(
  entries: readonly GitStatusEntry[],
  first: readonly DiffHunk[],
  second?: readonly DiffHunk[]
): { files: RemoteChange[]; additions: number; deletions: number } {
  const counts = new Map<string, ChangeCounts>()
  countHunks(counts, first)
  if (second) countHunks(counts, second)
  const files: RemoteChange[] = []
  let additions = 0
  let deletions = 0
  const entryCount = entries.length
  for (let index = 0; index < entryCount; index += 1) {
    const entry = entries[index]!
    const path = entry.path.relativePath
    const count = counts.get(path)
    files.push({
      path,
      entry,
      kind: changeKind(entry),
      staged: isStaged(entry),
      ...(count ? { additions: count.additions, deletions: count.deletions } : {}),
    })
    if (count) {
      additions += count.additions
      deletions += count.deletions
    }
  }
  files.sort(compareChanges)
  return { files, additions, deletions }
}

/** The changed files with their line counts, conflicts first and then by path. */
export function remoteChanges(
  entries: readonly GitStatusEntry[],
  hunks: readonly DiffHunk[]
): RemoteChange[] {
  return projectChanges(entries, hunks).files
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
  const { files, additions, deletions } = projectChanges(status.entries, unstaged, staged)
  const branch = shortRef(status.headRef ?? tree.branchRef ?? tree.headRef)
  const base = shortRef(tree.baseRef)
  return {
    checkout,
    repoId: tree.repoId,
    ...(branch ? { branch } : {}),
    ...(base && !SHA.test(base) && base !== branch ? { baseBranch: base } : {}),
    status,
    files,
    additions,
    deletions,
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
  const reads = await Promise.all([read('staged'), read('worktree')])
  const staged = reads[0]!
  const worktree = reads[1]!
  if (staged.length === 0) return worktree
  if (worktree.length === 0) return staged
  return [...staged, ...worktree]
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
  const binary = atob(value.bytes)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    const code = binary.charCodeAt(index)
    if (code === 0) throw new RemoteDevError('This file is not text.')
    bytes[index] = code
  }
  return {
    text: UTF8.decode(bytes),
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
  const chosen = new Set<string>()
  const paths: RemoteChange['entry']['path'][] = []
  const chosenCount = files.length
  for (let index = 0; index < chosenCount; index += 1) {
    const file = files[index]!
    chosen.add(file.path)
    paths.push(file.entry.path)
  }
  let other: RemoteChange | undefined
  const changedCount = changes.files.length
  for (let index = 0; index < changedCount; index += 1) {
    const file = changes.files[index]!
    if (file.staged && !chosen.has(file.path)) {
      other = file
      break
    }
  }
  if (other)
    throw new RemoteDevError(`${other.path} is already staged on ${machine.name}. Include it too.`)
  const link = await peerLink(workspaceId)
  const resource = worktreeResource(changes.checkout)
  await askRemote<GitStatus>(link, machine, {
    v: 1,
    operation: 'dev.git.stage',
    body: { worktreeId: changes.checkout.id, paths },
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
    hasUnchosenStaged(staged.entries, chosen)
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

type HistoryDecoder =
  (typeof import('@adea-ai/types/dev-runtime-history'))['decodeRuntimeEventHistoryPage']
let loadingHistoryDecoder: Promise<HistoryDecoder> | undefined
const historyDecoder = (): Promise<HistoryDecoder> =>
  (loadingHistoryDecoder ??= import('@adea-ai/types/dev-runtime-history').then(
    (module) => module.decodeRuntimeEventHistoryPage,
    (error) => {
      loadingHistoryDecoder = undefined
      throw error
    }
  ))

/** A page of the session's stored conversation, newest page first; older pages by cursor. */
export async function readRemoteHistory(
  workspaceId: string,
  machine: Machine,
  session: Pick<RemoteDevSession, 'id' | 'generation'>,
  cursor?: string,
  limit = HISTORY_PAGE
): Promise<RuntimeEventHistoryPage> {
  const link = await peerLink(workspaceId)
  const decodeRuntimeEventHistoryPage = await historyDecoder()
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

const ascendingEvents = new WeakMap<readonly RuntimeEvent[], boolean>()

function isStrictlyAscending(events: readonly RuntimeEvent[]): boolean {
  const cached = ascendingEvents.get(events)
  if (cached !== undefined) return cached
  let previous = Number.NEGATIVE_INFINITY
  let ascending = true
  const count = events.length
  for (let index = 0; index < count; index += 1) {
    const seq = Number(events[index]!.seq)
    if (!(seq > previous)) {
      ascending = false
      break
    }
    previous = seq
  }
  ascendingEvents.set(events, ascending)
  return ascending
}

function includesSeq(sorted: readonly RuntimeEvent[], event: RuntimeEvent): boolean {
  const target = Number(event.seq)
  let low = 0
  let high = sorted.length - 1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const candidate = sorted[middle]!
    const seq = Number(candidate.seq)
    if (seq === target) return candidate.seq === event.seq
    if (seq < target) low = middle + 1
    else high = middle - 1
  }
  return false
}

function mergeAscendingEvents(
  earlier: readonly RuntimeEvent[],
  later: readonly RuntimeEvent[]
): RuntimeEvent[] {
  const merged: RuntimeEvent[] = []
  const earlierLength = earlier.length
  const laterLength = later.length
  let left = 0
  let right = 0
  let out = 0
  if (earlierLength > 0 && laterLength > 0) {
    let first = earlier[0]!
    let second = later[0]!
    let firstSeq = Number(first.seq)
    let secondSeq = Number(second.seq)
    while (left < earlierLength && right < laterLength) {
      if (firstSeq < secondSeq) {
        merged[out++] = first
        left += 1
        if (left < earlierLength) {
          first = earlier[left]!
          firstSeq = Number(first.seq)
        }
      } else if (secondSeq < firstSeq) {
        merged[out++] = second
        right += 1
        if (right < laterLength) {
          second = later[right]!
          secondSeq = Number(second.seq)
        }
      } else {
        if (first.seq === second.seq) merged[out++] = first
        else {
          merged[out++] = first
          merged[out++] = second
        }
        left += 1
        right += 1
        if (left < earlierLength) {
          first = earlier[left]!
          firstSeq = Number(first.seq)
        }
        if (right < laterLength) {
          second = later[right]!
          secondSeq = Number(second.seq)
        }
      }
    }
  }
  while (left < earlierLength) merged[out++] = earlier[left++]!
  while (right < laterLength) merged[out++] = later[right++]!
  merged.length = out
  return merged
}

/** Two reads of one session's events as one list: each event once, in the machine's order. */
export function mergeRemoteEvents(
  earlier: readonly RuntimeEvent[],
  later: readonly RuntimeEvent[]
): readonly RuntimeEvent[] {
  if (earlier.length === 0) return later
  if (later.length === 0) return earlier
  if (isStrictlyAscending(earlier) && isStrictlyAscending(later)) {
    let allKnown = true
    for (let index = 0; index < later.length; index += 1) {
      if (!includesSeq(earlier, later[index]!)) {
        allKnown = false
        break
      }
    }
    if (allKnown) return earlier
    return mergeAscendingEvents(earlier, later)
  }
  const bySeq = new Map(earlier.map((event) => [event.seq, event]))
  const known = bySeq.size
  for (const event of later) if (!bySeq.has(event.seq)) bySeq.set(event.seq, event)
  if (bySeq.size === known) return earlier
  const merged = [...bySeq.values()]
  merged.sort((left, right) => Number(left.seq) - Number(right.seq))
  return merged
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
  let text = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
  const lines = hunk.lines
  const lineCount = lines.length
  for (let index = 0; index < lineCount; index += 1) {
    const line = lines[index]!
    text += `\n${DIFF_MARKS[line.kind]}${line.text}`
  }
  return text
}
