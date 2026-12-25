// One round of a pair (adea#317): bring the two folders in step once, and say what could not be.
//
// Git mode first lines the checkouts up: on the same branch, the one behind fast-forwards to the
// other through a git bundle (asked of whichever end has the newer commits); checkouts that
// diverged, sit on different branches or hold unresolved merges are listed and left alone, and
// their files wait too, since moving work in progress between different commits would mix them.
// Then (in both modes) the files move as reconcile.ts plans, each copy written with the content it
// replaces named, so a file changed mid-round is refused there and simply tried again next round.
import { randomUUID } from 'node:crypto'

import {
  FOLDER_SYNC_ISSUES_MAX,
  FOLDER_SYNC_MAX_FILE_BYTES,
  FOLDER_SYNC_WRITE_BYTES,
  folderSyncConflictPath,
  type FolderSyncActiveMode,
  type FolderSyncIssue,
} from '../../../../../../packages/types/src/folder-sync'
import type { SyncEndpoint } from './endpoint'
import { planSync, type BaseFacts, type FileFacts } from './reconcile'
import { FolderSyncError, type FolderManifest, type ReadSource, type WriteTarget } from './root'

/** What both folders held after the last round that settled each file. */
export type PairBase = Readonly<{
  files: Readonly<Record<string, BaseFacts>>
}>

export type RoundResult = Readonly<{
  base: PairBase
  issues: readonly FolderSyncIssue[]
  /** Files copied or deleted, and checkouts fast-forwarded. */
  moved: number
}>

const factsOf = (manifest: FolderManifest) =>
  new Map<string, FileFacts>(
    manifest.entries.map((entry) => [
      entry.p,
      { h: entry.h, s: entry.s, ...(entry.x ? { x: true } : {}) },
    ])
  )

/** Copies one file or bundle from one end to the other, chunk by chunk. */
async function transfer(
  from: SyncEndpoint,
  to: SyncEndpoint,
  source: ReadSource,
  size: number,
  sha256: string,
  target: WriteTarget
): Promise<string> {
  const upload = randomUUID()
  if (size === 0) {
    await to.write({ upload, offset: 0, data: new Uint8Array(0), size, sha256, target })
    return upload
  }
  let offset = 0
  while (offset < size) {
    const chunk = await from.read(source, offset)
    if (chunk.size !== size || chunk.data.byteLength === 0)
      throw new FolderSyncError('changed', 'the file changed while it was copied')
    for (let start = 0; start < chunk.data.byteLength; start += FOLDER_SYNC_WRITE_BYTES) {
      const data = chunk.data.subarray(start, start + FOLDER_SYNC_WRITE_BYTES)
      await to.write({ upload, offset, data, size, sha256, target })
      offset += data.byteLength
    }
  }
  return upload
}

const foldName = (path: string) => path.normalize('NFC').toLowerCase()
/** An end's listed names without case, made once a round and only when it has a delete. */
const foldedNames = (listed: ReadonlyMap<string, FileFacts>) => {
  let names: Set<string> | undefined
  return () => (names ??= new Set([...listed.keys()].map(foldName)))
}

/**
 * Whether a file an end no longer lists is really gone there. A file that became ignored, or sits
 * in a folder that cannot be read right now, is not listed either, and is not a deletion. Reading
 * at the largest offset moves no content: only a missing file answers `not_found`. A name listed
 * again in another case is a rename: a disk that ignores case still answers for the old one.
 */
async function isGone(
  end: SyncEndpoint,
  names: () => ReadonlySet<string>,
  path: string,
  sha256: string
): Promise<boolean> {
  if (names().has(foldName(path))) return true
  try {
    await end.read({ path, sha256 }, FOLDER_SYNC_MAX_FILE_BYTES)
    return false
  } catch (error) {
    if (error instanceof FolderSyncError) return error.code === 'not_found'
    throw error
  }
}

export async function runRound(input: {
  mode: FolderSyncActiveMode
  local: SyncEndpoint
  remote: SyncEndpoint
  base: PairBase
  /** What the person calls each machine, for the copies a conflict keeps. */
  localName: string
  remoteName: string
  now?: () => Date
}): Promise<RoundResult> {
  const at = (input.now ?? (() => new Date()))().toISOString()
  const issues: FolderSyncIssue[] = []
  const issue = (value: Omit<FolderSyncIssue, 'at'>) => {
    if (issues.length < FOLDER_SYNC_ISSUES_MAX) issues.push({ ...value, at })
  }
  let moved = 0
  let [local, remote] = await Promise.all([input.local.manifest(), input.remote.manifest()])

  if (input.mode === 'git') {
    const left = local.git
    const right = remote.git
    if (!left || !right) {
      if (!left) issue({ kind: 'not_git', side: 'this' })
      if (!right) issue({ kind: 'not_git', side: 'peer' })
      return { base: input.base, issues, moved }
    }
    if (left.unmerged || right.unmerged) {
      if (left.unmerged) issue({ kind: 'unmerged', side: 'this' })
      if (right.unmerged) issue({ kind: 'unmerged', side: 'peer' })
      return { base: input.base, issues, moved }
    }
    if ('branch' in left && 'branch' in right) {
      if (left.branch !== right.branch) {
        issue({ kind: 'other_branch' })
        return { base: input.base, issues, moved }
      }
      if (left.head !== right.head) {
        const lined = await lineUp(input, left.branch, left.head, right.head, issue)
        if (!lined.inStep) return { base: input.base, issues, moved: moved + lined.moved }
        moved += lined.moved
        // The fast-forward changed the files on one end: list them again.
        ;[local, remote] = await Promise.all([input.local.manifest(), input.remote.manifest()])
        const leftNow = local.git
        const rightNow = remote.git
        if (
          !leftNow ||
          !rightNow ||
          !('branch' in leftNow) ||
          !('branch' in rightNow) ||
          leftNow.head !== rightNow.head
        )
          return { base: input.base, issues, moved }
      }
    } else if (
      'branch' in left ||
      'branch' in right ||
      (left as { head?: string }).head !== (right as { head?: string }).head
    ) {
      // Detached or not yet committed on one end and not the same commit on the other.
      issue({ kind: 'other_branch' })
      return { base: input.base, issues, moved }
    }
  }

  const tooLarge = new Set([...local.tooLarge, ...remote.tooLarge])
  for (const path of [...tooLarge].toSorted()) issue({ kind: 'too_large', path })
  const files = new Map<string, BaseFacts>(Object.entries(input.base.files))
  const localFacts = factsOf(local)
  const remoteFacts = factsOf(remote)
  const localNames = foldedNames(localFacts)
  const remoteNames = foldedNames(remoteFacts)
  const steps = planSync({ base: files, local: localFacts, remote: remoteFacts, skip: tooLarge })
  const keep = (path: string, facts?: FileFacts | BaseFacts) => {
    if (facts) files.set(path, { h: facts.h, ...(facts.x ? { x: true } : {}) })
    else files.delete(path)
  }
  /** A name for the other machine's copy that neither folder holds yet. */
  const copyName = (path: string) => {
    for (let attempt = 1; ; attempt++) {
      const candidate = folderSyncConflictPath(path, input.remoteName, attempt)
      if (!localFacts.has(candidate) && !remoteFacts.has(candidate) && !files.has(candidate))
        return candidate
    }
  }

  for (const step of steps) {
    try {
      switch (step.kind) {
        case 'settled':
          keep(step.path, step.facts)
          break
        case 'push':
          await transfer(
            input.local,
            input.remote,
            { path: step.path, sha256: step.local.h },
            step.local.s,
            step.local.h,
            {
              path: step.path,
              base: step.remote?.h ?? null,
              ...(step.local.x ? { x: true } : {}),
            }
          )
          keep(step.path, step.local)
          moved++
          break
        case 'pull':
          await transfer(
            input.remote,
            input.local,
            { path: step.path, sha256: step.remote.h },
            step.remote.s,
            step.remote.h,
            {
              path: step.path,
              base: step.local?.h ?? null,
              ...(step.remote.x ? { x: true } : {}),
            }
          )
          keep(step.path, step.remote)
          moved++
          break
        case 'delete_remote':
          if (!(await isGone(input.local, localNames, step.path, step.remote.h))) break
          await input.remote.remove(step.path, step.remote.h)
          keep(step.path)
          moved++
          break
        case 'delete_local':
          if (!(await isGone(input.remote, remoteNames, step.path, step.local.h))) break
          await input.local.remove(step.path, step.local.h)
          keep(step.path)
          moved++
          break
        case 'conflict': {
          // Both versions are kept on both machines: the other machine's beside the file as a
          // copy, and this computer's in place. Each write names what it replaces, so an edit
          // made meanwhile on either end is refused rather than overwritten.
          const copy = copyName(step.path)
          const remoteVersion = { path: step.path, sha256: step.remote.h }
          await transfer(input.remote, input.local, remoteVersion, step.remote.s, step.remote.h, {
            path: copy,
            base: null,
          })
          // The copy now on this computer is the source for the other machine's: one download.
          await transfer(
            input.local,
            input.remote,
            { path: copy, sha256: step.remote.h },
            step.remote.s,
            step.remote.h,
            {
              path: copy,
              base: null,
            }
          )
          keep(copy, step.remote)
          await transfer(
            input.local,
            input.remote,
            { path: step.path, sha256: step.local.h },
            step.local.s,
            step.local.h,
            {
              path: step.path,
              base: step.remote.h,
              ...(step.local.x ? { x: true } : {}),
            }
          )
          keep(step.path, step.local)
          issue({ kind: 'both_changed', path: step.path, copy })
          moved += 3
          break
        }
      }
    } catch (error) {
      // A file that changed or vanished meanwhile waits for the next round; anything else (the
      // link going away) ends this one.
      if (error instanceof FolderSyncError && error.code !== 'unavailable') continue
      throw error
    }
  }
  return {
    base: { files: Object.fromEntries([...files].toSorted(([a], [b]) => (a < b ? -1 : 1))) },
    issues,
    moved,
  }
}

/**
 * Fast-forwards whichever checkout is behind. The other machine is asked first for commits past
 * this computer's head; when it has none to give (this computer is ahead, or they diverged), this
 * computer offers its own past the other machine's head.
 */
async function lineUp(
  input: Parameters<typeof runRound>[0],
  branch: string,
  localHead: string,
  remoteHead: string,
  issue: (value: Omit<FolderSyncIssue, 'at'>) => void
): Promise<Readonly<{ inStep: boolean; moved: number }>> {
  const fromRemote = await input.remote.bundleSince(branch, localHead)
  if (fromRemote.result === 'same') return { inStep: true, moved: 0 }
  if (fromRemote.result === 'other_branch') {
    issue({ kind: 'other_branch' })
    return { inStep: false, moved: 0 }
  }
  if (fromRemote.result === 'bundle') {
    const upload = await transfer(
      input.remote,
      input.local,
      { bundle: fromRemote.bundle },
      fromRemote.size,
      fromRemote.sha256,
      { bundle: true }
    )
    const applied = await input.local.apply(upload, branch, localHead, fromRemote.head)
    return settle(applied.result, 'this', issue)
  }
  const fromLocal = await input.local.bundleSince(branch, remoteHead)
  if (fromLocal.result === 'same') return { inStep: true, moved: 0 }
  if (fromLocal.result !== 'bundle') {
    issue({ kind: fromLocal.result === 'other_branch' ? 'other_branch' : 'diverged' })
    return { inStep: false, moved: 0 }
  }
  const upload = await transfer(
    input.local,
    input.remote,
    { bundle: fromLocal.bundle },
    fromLocal.size,
    fromLocal.sha256,
    { bundle: true }
  )
  const applied = await input.remote.apply(upload, branch, remoteHead, fromLocal.head)
  return settle(applied.result, 'peer', issue)
}

function settle(
  result: Awaited<ReturnType<SyncEndpoint['apply']>>['result'],
  side: 'this' | 'peer',
  issue: (value: Omit<FolderSyncIssue, 'at'>) => void
): Readonly<{ inStep: boolean; moved: number }> {
  switch (result) {
    case 'applied':
      return { inStep: true, moved: 1 }
    case 'kept_stash':
      issue({ kind: 'kept_stash', side })
      return { inStep: false, moved: 1 }
    case 'unmerged':
      issue({ kind: 'unmerged', side })
      return { inStep: false, moved: 0 }
    case 'diverged':
      issue({ kind: 'diverged' })
      return { inStep: false, moved: 0 }
    case 'other_branch':
      issue({ kind: 'other_branch' })
      return { inStep: false, moved: 0 }
    case 'changed':
      // The checkout moved meanwhile: the next round looks again.
      return { inStep: false, moved: 0 }
  }
}
