import { expect, test } from 'bun:test'

import type { DevCommand, Scope } from '@adea-ai/types/dev-runtime'
import {
  archiveTimeText,
  archivedProjectNames,
  archivedSessionOutcome,
  archivedSessionProjects,
  archivedWorkFolders,
  archivedWorkLine,
  hasArchivedWork,
  archivedSessionsRevision,
  createArchivedSessionsClient,
  groupArchivedSessions,
  type ArchivedSessionSummary,
} from '../src/archived-sessions'
import { archiveTimeLabel } from '../src/sidebar/archive-shelf-model'
import type { DevRuntimeService } from '../src/platform'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const items: ArchivedSessionSummary[] = [
  {
    id: 's1',
    projectId: 'p-adea',
    title: 'Fix toasts',
    archivedAt: '2026-11-10T10:00:00Z',
    generation: 1,
  },
  {
    id: 's2',
    projectId: 'p-adea',
    title: 'Sidebar split',
    archivedAt: '2026-11-12T10:00:00Z',
    generation: 1,
  },
  { id: 's3', projectId: 'p-cloud', title: 'Relay pin', archivedAt: 'legacy', generation: 2 },
  {
    id: 's4',
    projectId: 'p-cloud',
    title: 'Billing',
    archivedAt: '2026-11-01T10:00:00Z',
    generation: 1,
  },
]
const names = new Map([
  ['p-adea', 'adea'],
  ['p-cloud', 'adea-cloud'],
])

test('groups by project name with the newest session first and legacy rows last', () => {
  const groups = groupArchivedSessions(items, { names })
  expect(groups.map((group) => group.name)).toEqual(['adea', 'adea-cloud'])
  expect(groups[0]!.items.map((item) => item.id)).toEqual(['s2', 's1'])
  expect(groups[1]!.items.map((item) => item.id)).toEqual(['s4', 's3'])
})

test('search matches titles and project names; the project filter keeps one group', () => {
  expect(
    groupArchivedSessions(items, { names, query: 'pin' }).flatMap((g) => g.items.map((i) => i.id))
  ).toEqual(['s3'])
  expect(groupArchivedSessions(items, { names, query: 'CLOUD' }).map((g) => g.projectId)).toEqual([
    'p-cloud',
  ])
  expect(
    groupArchivedSessions(items, { names, projectId: 'p-adea' }).map((g) => g.projectId)
  ).toEqual(['p-adea'])
  expect(groupArchivedSessions(items, { names, projectId: 'p-adea', query: 'relay' })).toEqual([])
  expect(archivedSessionProjects(items, names)).toEqual([
    { id: 'p-adea', name: 'adea' },
    { id: 'p-cloud', name: 'adea-cloud' },
  ])
})

test('the client lists, deletes and restores over the runtime and bumps the revision', async () => {
  const commands: DevCommand[] = []
  const row = {
    id: 's1',
    scope,
    projectId: 'p-adea',
    worktreeId: 'w1',
    displayName: 'Fix toasts',
    archived: true,
    archivedAt: '2026-11-10T10:00:00Z',
    generation: 3,
  }
  // A Sandbox session lists its own guest branch: its worktree is the main checkout (on main).
  const sandboxRow = {
    ...row,
    id: 's2',
    worktreeId: 'w2',
    displayName: 'Try sandbox',
    executionMode: 'sandbox',
    branch: 'adea/brave-otter',
    folderPath: '/work/adea/.adea/worktrees/brave-otter',
  }
  const runtime: DevRuntimeService = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    capabilitySnapshot: async () => ({
      scope,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: new Date(0).toISOString(),
    }),
    execute: async (command) => {
      commands.push(command)
      switch (command.operation) {
        case 'dev.session.list':
          return { ok: true, value: { items: [row, sandboxRow] } } as never
        case 'dev.session.delete':
          return { ok: true, value: { ...row, version: 2 } } as never
        case 'dev.session.get':
          return { ok: true, value: row } as never
        case 'dev.worktree.list':
          return {
            ok: true,
            value: {
              items: [
                { id: 'w1', branchRef: 'refs/heads/feat/toasts' },
                { id: 'w2', headRef: 'main' },
                { id: 'w3' },
              ],
            },
          } as never
        case 'dev.session.unarchive':
          return {
            ok: true,
            value: {
              runtimeSessionId: 's1',
              worktreeId: 'w1',
              generation: 3,
              state: 'restored',
              scope,
            },
          } as never
        default:
          throw new Error(`unexpected ${command.operation}`)
      }
    },
  }
  const client = createArchivedSessionsClient(runtime)
  const listed = await client.list()
  expect(listed).toEqual([
    {
      id: 's1',
      projectId: 'p-adea',
      title: 'Fix toasts',
      archivedAt: '2026-11-10T10:00:00Z',
      generation: 3,
      worktreeId: 'w1',
    },
    {
      id: 's2',
      projectId: 'p-adea',
      title: 'Try sandbox',
      archivedAt: '2026-11-10T10:00:00Z',
      generation: 3,
      worktreeId: 'w2',
      branch: 'adea/brave-otter',
      projectFolder: 'adea',
    },
  ])
  expect([...(await client.branches())]).toEqual([
    ['w1', 'feat/toasts'],
    ['w2', 'main'],
  ])
  expect(commands.at(-1)?.body).toEqual({ limit: 500 })
  const before = archivedSessionsRevision()
  await client.remove(listed[0]!)
  expect(commands.at(-1)?.operation).toBe('dev.session.delete')
  expect(commands.at(-1)?.body).toEqual({ runtimeSessionId: 's1', expectedGeneration: 3 })
  await client.restore(listed[0]!)
  expect(commands.at(-1)?.operation).toBe('dev.session.unarchive')
  expect(archivedSessionsRevision()).toBe(before + 2)
})

test('a removed project goes by the folder its sessions worked in', () => {
  const listed = [
    { ...items[0]!, projectId: 'gone', projectFolder: 'shop' },
    { ...items[0]!, id: 'other', projectId: 'p-adea', projectFolder: 'adea-checkout' },
  ]
  const all = archivedProjectNames(listed, new Map([['p-adea', 'Adea']]))
  expect([all.get('gone'), all.get('p-adea')]).toEqual(['shop', 'Adea'])
})

test('search matches a branch, and an outcome names only a session that did not just stop', () => {
  const withWorktrees = items.map((item, index) => ({ ...item, worktreeId: `w${index}` }))
  const branches = new Map([['w2', 'relay/pin-fix']])
  expect(
    groupArchivedSessions(withWorktrees, { names, branches, query: 'pin-fix' }).flatMap((g) =>
      g.items.map((i) => i.id)
    )
  ).toEqual(['s3'])
  expect(archivedSessionOutcome('completed')).toBe('Done')
  expect(archivedSessionOutcome('failed')).toBe('Failed')
  expect(archivedSessionOutcome('cancelled')).toBe('Stopped')
  expect(archivedSessionOutcome('disconnected')).toBeUndefined()
  expect(archivedSessionOutcome(undefined)).toBeUndefined()
})

test('without a bound runtime the client refuses instead of guessing a scope', async () => {
  const runtime = {
    state: () => ({ status: 'unavailable', reason: 'unavailable' }),
    preferenceScope: () => undefined,
    capabilitySnapshot: async () => {
      throw new Error('unused')
    },
    execute: async () => {
      throw new Error('unused')
    },
  } as unknown as DevRuntimeService
  await expect(createArchivedSessionsClient(runtime).list()).rejects.toThrow('local runtime')
})

// #336 Q18: the delete confirmation names what leaves the sandbox, and where it is saved.
test('the work line counts uncommitted and untracked files and commits, or says it cannot', () => {
  expect(
    archivedWorkLine([undefined, { state: 'read', uncommitted: 0, untracked: 0, commits: 0 }])
  ).toBeUndefined()
  expect(
    archivedWorkLine([
      { state: 'read', uncommitted: 2, untracked: 0, commits: 0 },
      { state: 'read', uncommitted: 0, untracked: 1, commits: 3 },
    ])
  ).toBe(
    'Removes 2 uncommitted files, 1 untracked file and 3 commits from the sandbox. ADEA saves them to its handoff folder first.'
  )
  expect(archivedWorkLine([{ state: 'read', uncommitted: 1, untracked: 0, commits: 0 }])).toBe(
    'Removes 1 uncommitted file from the sandbox. ADEA saves them to its handoff folder first.'
  )
  expect(archivedWorkLine([{ state: 'unknown' }])).toContain("can't be counted")
})

// #344 Q18/Q32: the confirm names the files, up to five, then how many more.
test('the work line names up to five files, then how many more', () => {
  expect(
    archivedWorkLine([
      {
        state: 'read',
        uncommitted: 1,
        untracked: 1,
        commits: 0,
        environment: 'worktree',
        savedTo: '/data/handoff/wt-1',
        files: ['src/app.ts', 'notes.txt'],
      },
    ])
  ).toBe(
    'Removes 1 uncommitted file and 1 untracked file from the worktree: src/app.ts and notes.txt. ADEA saves them to /data/handoff/wt-1 first. The branch and its commits stay.'
  )
  expect(
    archivedWorkLine([
      {
        state: 'read',
        uncommitted: 3,
        untracked: 9,
        commits: 0,
        environment: 'sandbox',
        files: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      },
    ])
  ).toBe(
    'Removes 3 uncommitted files and 9 untracked files from the sandbox: a, b, c, d, e and 7 more. ADEA saves them to its handoff folder first.'
  )
})

// #336 Q18/Q32 recheck: the line names the folder the work is saved to, and a worktree's branch.
test('the work line names the handoff folder and keeps a worktree branch', () => {
  expect(
    archivedWorkLine([
      {
        state: 'read',
        uncommitted: 1,
        untracked: 2,
        commits: 0,
        environment: 'worktree',
        savedTo: '/data/dev-runtime/worktrees/handoff/wt-1',
      },
    ])
  ).toBe(
    'Removes 1 uncommitted file and 2 untracked files from the worktree. ADEA saves them to /data/dev-runtime/worktrees/handoff/wt-1 first. The branch and its commits stay.'
  )
  expect(
    archivedWorkLine([
      {
        state: 'read',
        uncommitted: 0,
        untracked: 1,
        commits: 1,
        environment: 'sandbox',
        savedTo: '/data/handoff/adea-a',
      },
      {
        state: 'read',
        uncommitted: 0,
        untracked: 1,
        commits: 0,
        environment: 'sandbox',
        savedTo: '/data/handoff/adea-b',
      },
      // Nothing to save here: its folder is not named.
      {
        state: 'read',
        uncommitted: 0,
        untracked: 0,
        commits: 0,
        environment: 'worktree',
        savedTo: '/data/elsewhere/wt-2',
      },
    ])
  ).toBe(
    'Removes 2 untracked files and 1 commit from the sandbox. ADEA saves them first, each to its own folder in /data/handoff.'
  )
  expect(archivedWorkLine([{ state: 'unknown', environment: 'worktree' }])).toBe(
    "Its worktree can't be read, so its work can't be counted. ADEA keeps the worktree until its work is saved."
  )
  const kept = { state: 'read', uncommitted: 0, untracked: 0, commits: 0 } as const
  expect(archivedWorkLine([{ ...kept, keptAt: '/repo/.adea/worktrees/a' }])).toBe(
    "This can't be undone. The worktree at /repo/.adea/worktrees/a stays."
  )
  expect(
    archivedWorkLine([
      { ...kept, untracked: 1, savedTo: '/saved', keptAt: '/repo/.adea/worktrees/a' },
      { ...kept, keptAt: '/repo/.adea/worktrees/b' },
    ])
  ).toBe(
    'Removes 1 untracked file from the sandbox. ADEA saves them to /saved first. 2 worktrees stay in /repo/.adea/worktrees.'
  )
  expect(
    archivedWorkFolders([
      { state: 'read', uncommitted: 1, untracked: 0, commits: 0, savedTo: '/a' },
      { state: 'read', uncommitted: 1, untracked: 0, commits: 0, savedTo: '/a' },
      { state: 'unknown' },
    ])
  ).toEqual(['/a'])
  expect(hasArchivedWork({ state: 'read', uncommitted: 0, untracked: 0, commits: 0 })).toBe(false)
})

test('a group whose sessions are unchanged keeps its object across a search', () => {
  const first = groupArchivedSessions(items, { names })
  const adea = first.find((group) => group.projectId === 'p-adea')!
  // "cloud" matches every session of the cloud group (by its name) and none of the checkout's.
  const narrowed = groupArchivedSessions(items, { names, query: 'cloud' }, first)
  expect(narrowed.map((group) => group.projectId)).toEqual(['p-cloud'])
  expect(narrowed[0]).toBe(first.find((group) => group.projectId === 'p-cloud'))
  expect(narrowed).not.toContain(adea)
  // Nothing changed: the same objects come back.
  const again = groupArchivedSessions(items, { names }, first)
  expect(again).toEqual(first)
  expect(again.every((group, index) => group === first[index])).toBe(true)
  // A changed group is a new object, and its unchanged sessions stay the same items.
  const renamed = groupArchivedSessions(items, { names: new Map([['p-adea', 'adea-app']]) }, first)
  expect(renamed.find((group) => group.projectId === 'p-adea')).not.toBe(adea)
})

test('archiveTimeText reads the same words as archiveTimeLabel', () => {
  for (const value of [
    '2026-11-10T10:00:00Z',
    '2025-01-02T23:59:00.000Z',
    'legacy',
    '',
    '2026-13-99T00:00:00Z',
  ])
    expect(archiveTimeText(value)).toBe(archiveTimeLabel(value))
})

test('search ignores accents in titles, project names and branches', () => {
  const [item] = items
  const found = (title: string, query: string) =>
    groupArchivedSessions([{ ...item!, title }], { names, query }).length
  expect(found('Révision du café', 'CAFE')).toBe(1)
  expect(found('Revision du cafe', 'café')).toBe(1)
  expect(found('Révision du café', 'thé')).toBe(0)
})
