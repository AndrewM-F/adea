/*
 * A look at an approved folder on an SSH machine: its directories and files, what git says has
 * changed, and read-only text of one file or one change. Every call is a typed dev.machine.* read
 * bound to the root id; the machine proves each path under the root, so a path typed here can name
 * nothing outside it. Kept apart from the rendering so it is testable without a DOM.
 */
import type {
  DevError,
  DevReply,
  MachineFileEntry,
  MachineGitDiff,
  MachineGitStatus,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_machine_fileList,
  devOperationMetadataFor_dev_machine_fileRead,
  devOperationMetadataFor_dev_machine_gitDiff,
  devOperationMetadataFor_dev_machine_gitStatus,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { createEffect, createSignal, untrack } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import type { DevRuntimeService } from '../platform'
import { createLatest } from '../polling'

export type FolderPreview = Readonly<{
  title: string
  kind: 'file' | 'change'
  text: string
  note?: string
}>

function failureMessage(error: unknown, fallback: string): string {
  const typed = (error as { error?: DevError } | null)?.error
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

/** Join a folder path and a child name, relative to the root. */
export function childPath(directory: string, name: string): string {
  return directory === '' ? name : `${directory}/${name}`
}

/** The parent of a relative path; the root is its own parent. */
export function parentPath(directory: string): string {
  const cut = directory.lastIndexOf('/')
  return cut < 0 ? '' : directory.slice(0, cut)
}

export function createFolderController(input: {
  runtime: DevRuntimeService
  scope: () => Scope | undefined
  rootId: () => string
}) {
  const [directory, setDirectory] = createSignal('')
  const [entries, setEntries] = createSignal<readonly MachineFileEntry[]>([])
  const [git, setGit] = createSignal<MachineGitStatus | 'not_git' | undefined>()
  /** Why the changes could not be read: only Source control says it, the files are still there. */
  const [gitError, setGitError] = createSignal<string | undefined>()
  const [preview, setPreview] = createSignal<FolderPreview | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  const [loading, setLoading] = createSignal(false)

  async function send(metadata: BoundDevOperationMetadata, body: Record<string, unknown>) {
    const scope = input.scope()
    if (!scope) throw new Error('no runtime scope')
    const reply: DevReply = await input.runtime.execute(
      buildDevCommandFromMetadata(metadata, { scope, body })
    )
    if (!reply.ok) throw reply
    return reply.value
  }

  // A reply for a folder the person has since left is dropped.
  const current = (rootId: string) => input.rootId() === rootId
  // Of overlapping listings, and of overlapping file or change reads, only the newest lands: a slow
  // reply for a directory or file the person has already moved past never replaces the newer one.
  const listing = createLatest()
  const reading = createLatest()

  async function list(path: string): Promise<void> {
    const rootId = input.rootId()
    const latest = listing.begin()
    setLoading(true)
    setError(undefined)
    try {
      const page = (await send(devOperationMetadataFor_dev_machine_fileList, {
        rootId,
        ...(path ? { path } : {}),
      })) as { items: readonly MachineFileEntry[] }
      if (!latest() || !current(rootId)) return
      setDirectory(path)
      // Directories first, then files, each alphabetical.
      setEntries(
        page.items.toSorted(
          (a, b) =>
            Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
            a.name.localeCompare(b.name)
        )
      )
    } catch (caught) {
      if (latest() && current(rootId))
        setError(failureMessage(caught, "Couldn't list this folder."))
    } finally {
      if (latest() && current(rootId)) setLoading(false)
    }
  }

  async function readGit(): Promise<void> {
    const rootId = input.rootId()
    setGitError(undefined)
    try {
      const status = (await send(devOperationMetadataFor_dev_machine_gitStatus, {
        rootId,
      })) as MachineGitStatus
      if (current(rootId)) setGit(status)
    } catch (caught) {
      const code = (caught as { error?: DevError } | null)?.error?.code
      if (!current(rootId)) return
      // A folder that is not a git repository is a normal state, not a failure.
      if (code === 'not_git_repo') setGit('not_git')
      else {
        setGit(undefined)
        setGitError(failureMessage(caught, "Couldn't read this folder's changes."))
      }
    }
  }

  async function open(name: string, kind: MachineFileEntry['kind']): Promise<void> {
    if (kind === 'directory') return list(childPath(directory(), name))
    if (kind !== 'file') return
    return read(childPath(directory(), name))
  }

  async function read(path: string): Promise<void> {
    const rootId = input.rootId()
    const latest = reading.begin()
    setError(undefined)
    try {
      const content = (await send(devOperationMetadataFor_dev_machine_fileRead, {
        rootId,
        path,
      })) as { text: string; lines: number }
      if (latest() && current(rootId)) setPreview({ title: path, kind: 'file', text: content.text })
    } catch (caught) {
      if (latest() && current(rootId)) setError(failureMessage(caught, "Couldn't read that file."))
    }
  }

  /**
   * What changed in a file, as status lists it: its staged diff, then what changed after staging.
   * Git has no diff for a new file that is not staged, so that one shows its text.
   */
  async function showChange(entry: MachineGitStatus['entries'][number]): Promise<void> {
    const { path } = entry
    if (entry.index === '?') return showNewFile(path)
    const rootId = input.rootId()
    const latest = reading.begin()
    setError(undefined)
    try {
      const staged = entry.index !== ' '
      const sides = staged && entry.worktree !== ' ' ? [true, false] : [staged]
      const diffs = (await Promise.all(
        sides.map((side) =>
          send(devOperationMetadataFor_dev_machine_gitDiff, { rootId, file: path, staged: side })
        )
      )) as MachineGitDiff[]
      if (!latest() || !current(rootId)) return
      setPreview({
        title: path,
        kind: 'change',
        text: diffs.map((side) => side.diff).join('\n'),
        ...(diffs.some((side) => side.truncated) ? { note: 'The diff is cut short.' } : {}),
      })
    } catch (caught) {
      if (latest() && current(rootId))
        setError(failureMessage(caught, "Couldn't read that change."))
    }
  }

  function showNewFile(path: string): Promise<void> | undefined {
    if (!path.endsWith('/')) return read(path)
    // Git lists a folder with nothing tracked in it as one entry.
    reading.begin()
    setPreview({ title: path, kind: 'change', text: '', note: 'New folder. Open it in Files.' })
    return undefined
  }

  createEffect(
    () => input.rootId(),
    () => {
      setDirectory('')
      setEntries([])
      setGit(undefined)
      setPreview(undefined)
      setError(undefined)
      // The reads take the folder as it is now; they are not dependencies of this effect.
      untrack(() => {
        void list('')
        void readGit()
      })
    }
  )

  return {
    directory,
    entries,
    git,
    gitError,
    preview,
    error,
    loading,
    open,
    up: () => list(parentPath(directory())),
    refresh: async () => {
      await Promise.all([list(directory()), readGit()])
    },
    showChange,
    closePreview: () => setPreview(undefined),
  }
}
