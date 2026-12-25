import { describe, expect, test } from 'bun:test'

import { createViewAdapter } from '../../src/adapters'
import type { NavLeaf, NavProject } from '../../src/model'

const repo: NavProject = {
  id: 'adea',
  name: 'adea',
  source: 'local_repo',
  sortOrder: 0,
  leaves: [],
}
const notes: NavProject = { ...repo, id: 'brand', name: 'Brand and launch', source: 'none' }
const remote: NavProject = { ...repo, id: 'api', name: 'pink-binder-api', source: 'remote_only' }

const worktree: NavLeaf = {
  id: 'wt',
  kind: 'worktree',
  projectId: 'adea',
  branchRef: 'sidebar-ux-redesign',
  title: 'Redesign the sidebar',
  status: 'running',
  lastActivityAt: '2026-10-05T10:00:00.000Z',
}
const checkout: NavLeaf = { ...worktree, id: 'co', kind: 'checkout', branchRef: 'main' }
const branchOnly: NavLeaf = { ...worktree, id: 'b', title: undefined }
const titleOnly: NavLeaf = { ...worktree, id: 't', kind: 'task', branchRef: undefined }

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id)

describe('dev adapter', () => {
  const dev = createViewAdapter()

  test('nouns and labels', () => {
    expect(dev.nouns).toEqual({ project: 'Project', leaf: 'worktree' })
    expect(dev.showCheckoutRow).toBe(true)
    // A renamed worktree shows its name, with its branch on hover; any other row its branch.
    expect(dev.leafLabel(worktree)).toEqual({ text: 'Redesign the sidebar', mono: false })
    expect(dev.leafSecondary(worktree)).toBe('sidebar-ux-redesign')
    expect(dev.leafLabel(branchOnly)).toEqual({ text: 'sidebar-ux-redesign', mono: true })
    expect(dev.leafLabel(checkout)).toEqual({ text: 'main', mono: true })
    expect(dev.leafSecondary(checkout)).toBe('Redesign the sidebar')
    expect(dev.leafLabel(titleOnly)).toEqual({ text: 'Redesign the sidebar', mono: false })
    expect(dev.leafSecondary(titleOnly)).toBeUndefined()
  })

  test('every project adds a session, with or without a repository', () => {
    expect(dev.createLeafLabel(repo)).toBe('New session')
    expect(dev.createLeafLabel(remote)).toBe('New session')
    expect(dev.createLeafLabel(notes)).toBe('New session')
    expect(dev.createProjectLabel).toBe('Add project')
  })

  test('menus', () => {
    // Renaming and the rest live in the project's settings dialog.
    expect(dev.projectMenu(repo)).toEqual([
      { id: 'share', label: 'Share' },
      { id: 'archive', label: 'Archive' },
      { id: 'delete', label: 'Delete', destructive: true, separatorBefore: true },
    ])
    expect(ids(dev.leafMenu(worktree))).toEqual([
      'rename',
      'copy-link',
      'share',
      'open-in-finder',
      'archive',
      'delete',
    ])
    expect(ids(dev.leafMenu(checkout))).toEqual(['copy-path', 'open-in-finder', 'share'])
  })

  test('the checkout never offers archive or delete; branch switching is behind a flag', () => {
    const flagged = createViewAdapter({ branchSwitching: true })
    expect(ids(flagged.leafMenu(checkout))).toEqual([
      'switch-branch',
      'copy-path',
      'open-in-finder',
      'share',
    ])
    for (const adapter of [createViewAdapter(), flagged]) {
      expect(ids(adapter.leafMenu(checkout))).not.toContain('delete')
      expect(ids(adapter.leafMenu(checkout))).not.toContain('archive')
    }
  })
})

describe('dev leaf nouns', () => {
  const dev = createViewAdapter()

  test('worktrees and checkouts are worktrees; a cloud task stays a task', () => {
    expect(dev.leafNoun(worktree)).toBe('Worktree')
    expect(dev.leafNoun(checkout)).toBe('Worktree')
    expect(dev.leafNoun(titleOnly)).toBe('Task')
    expect(dev.leafLabel(branchOnly)).toEqual({ text: 'sidebar-ux-redesign', mono: true })
  })
})

const machine = (connection: 'connected' | 'unreachable'): NavProject => ({
  ...repo,
  id: 'machine:lab',
  name: 'lab',
  source: 'none',
  machine: { connection },
})

describe('machine locations', () => {
  const adapter = createViewAdapter()
  const folder: NavLeaf = {
    ...worktree,
    id: 'root',
    branchRef: undefined,
    title: 'app',
    machine: 'lab',
  }

  test('a connected machine shows its name; one that is not says why beside it', () => {
    expect(adapter.projectLabel(machine('connected'))).toEqual({ text: 'lab' })
    expect(adapter.projectLabel(machine('unreachable'))).toEqual({
      text: 'lab',
      hint: 'unreachable',
    })
  })

  test('an approved folder is a location: no worktree actions, labelled by its name', () => {
    expect(adapter.leafMenu(folder)).toEqual([])
    expect(adapter.leafLabel(folder)).toEqual({ text: 'app', mono: false })
    expect(adapter.leafMenu(worktree).length).toBeGreaterThan(0)
  })
})
