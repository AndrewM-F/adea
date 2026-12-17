import { describe, expect, test } from 'bun:test'
import type { NavTree } from '@adea-ai/workspace-nav/model'

import {
  DEV_NAV_MARKS_STORAGE_KEY,
  applyDevNavMarks,
  clearDevNavUnread,
  emptyDevNavMarks,
  normalizeDevNavMarks,
  readDevNavMarks,
  setDevNavMark,
  writeDevNavMarks,
} from '../src/sidebar/nav-marks'

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

const tree = {
  activeWorkspaceId: 'w1',
  workspaces: [
    {
      id: 'w1',
      name: 'Workspace',
      projects: [
        { id: 'p1', name: 'One', leaves: [{ id: 'a' }, { id: 'b' }] },
        { id: 'p2', name: 'Two', leaves: [{ id: 'c' }] },
      ],
    },
  ],
} as unknown as NavTree

describe('dev sidebar pins and unread marks', () => {
  test('marks round-trip per workspace and survive unreadable storage', () => {
    const storage = memoryStorage()
    expect(readDevNavMarks('w1', storage)).toEqual(emptyDevNavMarks)
    const marks = setDevNavMark(
      setDevNavMark(emptyDevNavMarks, 'pinnedProjects', 'p2', true),
      'unreadLeaves',
      'a',
      true
    )
    expect(writeDevNavMarks('w1', marks, storage)).toBe(true)
    expect(readDevNavMarks('w1', storage)).toEqual(marks)
    expect(readDevNavMarks('w2', storage)).toEqual(emptyDevNavMarks)
    expect(readDevNavMarks('w1', memoryStorage({ [DEV_NAV_MARKS_STORAGE_KEY]: '{nope' }))).toEqual(
      emptyDevNavMarks
    )
    expect(readDevNavMarks('w1', undefined)).toEqual(emptyDevNavMarks)
    expect(normalizeDevNavMarks({ pinnedLeaves: ['a', 7, 'a', ''] }).pinnedLeaves).toEqual(['a'])
    expect(normalizeDevNavMarks({ renamedLeaves: ['s', 's'] }).renamedLeaves).toEqual(['s'])
  })

  test('setting a mark twice or clearing an absent one keeps the same value', () => {
    const pinned = setDevNavMark(emptyDevNavMarks, 'pinnedLeaves', 'a', true)
    expect(setDevNavMark(pinned, 'pinnedLeaves', 'a', true)).toBe(pinned)
    expect(setDevNavMark(pinned, 'pinnedLeaves', 'b', false)).toBe(pinned)
    expect(setDevNavMark(pinned, 'pinnedLeaves', 'a', false).pinnedLeaves).toEqual([])
    expect(clearDevNavUnread(pinned, ['a'])).toBe(pinned)
  })

  test('marks land on the tree and reading a project clears its unread marks', () => {
    expect(applyDevNavMarks(tree, emptyDevNavMarks)).toBe(tree)
    const marks = {
      pinnedProjects: ['p2'],
      pinnedLeaves: ['b'],
      unreadLeaves: ['a', 'c'],
      renamedLeaves: [],
      closedWorktreeTabs: [],
      hiddenProjects: [],
    }
    const projects = applyDevNavMarks(tree, marks).workspaces[0]!.projects!
    expect(projects[1]!.pinned).toBe(true)
    expect(projects[0]!.pinned).toBeUndefined()
    expect(projects[0]!.leaves[1]!.pinned).toBe(true)
    expect(projects[0]!.leaves[0]!.unread).toEqual({ count: 0, marked: true })
    expect(clearDevNavUnread(marks, ['a', 'b']).unreadLeaves).toEqual(['c'])
  })

  test('a project removed from the sidebar leaves the tree until it is put back', () => {
    const hidden = setDevNavMark(emptyDevNavMarks, 'hiddenProjects', 'p1', true)
    expect(applyDevNavMarks(tree, hidden).workspaces[0]!.projects!.map(({ id }) => id)).toEqual([
      'p2',
    ])
    const storage = memoryStorage()
    writeDevNavMarks('w1', hidden, storage)
    expect(readDevNavMarks('w1', storage).hiddenProjects).toEqual(['p1'])
    const back = setDevNavMark(hidden, 'hiddenProjects', 'p1', false)
    expect(applyDevNavMarks(tree, back).workspaces[0]!.projects!.map(({ id }) => id)).toEqual([
      'p1',
      'p2',
    ])
  })
})
