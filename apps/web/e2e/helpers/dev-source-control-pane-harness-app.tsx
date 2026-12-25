import './harness.css'
import type { DevCommand, DevReply, DiffHunk, Scope } from '@adea-ai/types/dev-runtime'
import { render } from '@solidjs/web'

import type { DevRuntimeService } from '../../../../packages/dev-view/src/platform'
import { SourceControlPane } from '../../../../packages/dev-view/src/source-control/source-control-pane'

// The Source control pane over a small in-memory repository: the fake keeps an index per path, so
// stage, unstage, discard and commit change what the next status read returns.
const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const worktreeId = '00000000-0000-4000-8000-000000000004'
const generation = 3
const rootIdentity = { mtimeNs: '1700000000000000000', size: '4096' }
const observedAt = '2026-01-02T03:04:05.000Z'

type Change = { path: string; staged: string; unstaged: string; untracked: boolean }
let changes: Change[] = [
  {
    path: 'packages/dev-view/src/source-control/source-control-pane.tsx',
    staged: '.',
    unstaged: 'M',
    untracked: false,
  },
  {
    path: 'packages/dev-view/src/files/files-pane.css',
    staged: 'M',
    unstaged: 'M',
    untracked: false,
  },
  { path: 'README.md', staged: 'M', unstaged: '.', untracked: false },
  { path: 'docs/guides/removed.md', staged: '.', unstaged: 'D', untracked: false },
  { path: 'apps/web/e2e/new-spec.ts', staged: '.', unstaged: '.', untracked: true },
]
const commits = [
  {
    sha: 'a'.repeat(40),
    subject: 'feat(dev-view): terminal pane chords',
    authorName: 'Fixture Author',
  },
  {
    sha: 'b'.repeat(40),
    subject: 'fix(dev-view): bare Ctrl keys on a Mac',
    authorName: 'Fixture Author',
  },
]
const calls: Array<{ operation: string; paths?: string[]; message?: string }> = []

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt,
  } as DevReply
}

function pathsOf(command: DevCommand): string[] {
  return ((command.body.paths ?? []) as Array<{ relativePath: string }>).map(
    (path) => path.relativePath
  )
}

const hunk = (relativePath: string): DiffHunk =>
  ({
    path: { worktreeId, rootIdentity, relativePath },
    oldStart: 12,
    oldLines: 3,
    newStart: 12,
    newLines: 4,
    lines: [
      { kind: 'context', text: 'const rows = changeEntries(status)' },
      { kind: 'delete', text: 'const staged = grouped.staged' },
      { kind: 'add', text: 'const staged = rows.filter(isStaged)' },
      { kind: 'add', text: 'const count = staged.length' },
      { kind: 'context', text: 'return count' },
    ],
  }) as unknown as DiffHunk

const slow = new URLSearchParams(location.search).get('slow') === '1'
let hunkStaged = false

const runtime: DevRuntimeService = {
  state: () => ({ status: 'ready' }),
  preferenceScope: () => scope,
  execute: async (command) => {
    const paths = pathsOf(command)
    // `?slow=1` answers after a frame or two, as a real git command does.
    if (slow) await new Promise((answer) => setTimeout(answer, 60))
    switch (command.operation) {
      case 'dev.worktree.list':
        return reply(command, {
          items: [
            {
              id: worktreeId,
              generation,
              lifecycle: 'ready',
              archived: false,
              rootIdentity,
              headRef: 'feat/dev-files-sidebar-source-control',
            },
          ],
        })
      case 'dev.git.status':
        return reply(command, {
          worktreeId,
          headRef: 'feat/dev-files-sidebar-source-control',
          headSha: 'c'.repeat(40),
          indexSha: '0'.repeat(40),
          entries: changes.map((change) => ({
            path: { worktreeId, rootIdentity, relativePath: change.path },
            staged: change.staged,
            unstaged: change.unstaged,
            untracked: change.untracked,
          })),
          observedAt,
        })
      case 'dev.git.stage':
        calls.push({ operation: command.operation, paths })
        changes = changes.map((change) =>
          paths.includes(change.path)
            ? {
                ...change,
                staged: change.untracked
                  ? 'A'
                  : change.unstaged !== '.'
                    ? change.unstaged
                    : change.staged,
                unstaged: '.',
                untracked: false,
              }
            : change
        )
        return reply(command, {})
      case 'dev.git.unstage':
        calls.push({ operation: command.operation, paths })
        changes = changes.map((change) =>
          paths.includes(change.path)
            ? change.staged === 'A'
              ? { ...change, staged: '.', unstaged: '.', untracked: true }
              : { ...change, unstaged: change.staged, staged: '.' }
            : change
        )
        return reply(command, {})
      case 'dev.git.discardPlan':
        calls.push({ operation: command.operation, paths })
        return reply(command, { id: `plan:${paths.join(',')}`, digest: 'digest', blockers: [] })
      case 'dev.git.discardCommit': {
        const discarded = String(command.body.planId).slice('plan:'.length).split(',')
        calls.push({ operation: command.operation, paths: discarded })
        changes = changes
          .map((change) =>
            discarded.includes(change.path) ? { ...change, unstaged: '.' } : change
          )
          .filter((change) => change.staged !== '.' || change.unstaged !== '.' || change.untracked)
        return reply(command, {})
      }
      case 'dev.git.hunkStagingPlan':
        return reply(command, { id: 'hunk-plan', digest: 'digest' })
      case 'dev.git.hunkStagingCommit':
        calls.push({ operation: command.operation })
        hunkStaged = true
        return reply(command, {})
      case 'dev.git.commit':
        calls.push({ operation: command.operation, message: String(command.body.message) })
        commits.unshift({
          sha: 'd'.repeat(40),
          subject: String(command.body.message),
          authorName: 'Fixture Author',
        })
        changes = changes
          .map((change) => ({ ...change, staged: '.' }))
          .filter((change) => change.unstaged !== '.' || change.untracked)
        return reply(command, {})
      case 'dev.git.history':
        return reply(command, { items: [...commits] })
      case 'dev.git.fetch':
        calls.push({ operation: command.operation })
        return reply(command, {})
      case 'dev.git.diff':
        return reply(command, {
          items:
            hunkStaged || !command.body.path
              ? []
              : [hunk((command.body.path as { relativePath: string }).relativePath)],
        })
      default:
        throw new Error(`Unexpected Source control operation: ${command.operation}`)
    }
  },
}

const root = document.getElementById('harness-root')
if (!root) throw new Error('Source control harness root is missing')

render(() => <SourceControlPane runtime={runtime} worktreeId={worktreeId} />, root)

window.devSourceControlHarness = { calls: () => calls.map((call) => ({ ...call })) }

declare global {
  interface Window {
    devSourceControlHarness: {
      calls(): Array<{ operation: string; paths?: string[]; message?: string }>
    }
  }
}
