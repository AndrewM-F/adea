// Two records Dev view reads once and keeps in memory: the commands run in each project's terminals
// and the machines each workspace turned off. The window stays open through a sign-out, which
// deletes both, so its next save must start from what is stored, not from the last account's copy.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  createWorkspaceMachines,
  workspaceMachinesStorageKey,
} from '../src/machines/workspace-machines'
import {
  projectCommandHistory,
  rememberProjectCommand,
  resetCommandHistoryForTests,
} from '../src/terminal/command-history'

const HISTORY_KEY = 'adea.terminal.commandHistory.v1'

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  }
}

afterEach(() => resetCommandHistoryForTests())

describe('terminal command history', () => {
  test('commands of the account that signed out are not suggested, nor saved for the next one', () => {
    const storage = memoryStorage()
    resetCommandHistoryForTests(storage)
    rememberProjectCommand('project', 'deploy --token alice')
    expect(projectCommandHistory('project')).toEqual(['deploy --token alice'])
    storage.removeItem(HISTORY_KEY)
    expect(projectCommandHistory('project')).toEqual([])
    rememberProjectCommand('other', 'ls')
    expect(JSON.parse(storage.getItem(HISTORY_KEY)!)).toEqual({ other: ['ls'] })
    expect(projectCommandHistory('project')).toEqual([])
    expect(projectCommandHistory('other')).toEqual(['ls'])
  })

  test('a command another window saved is kept when this one saves', () => {
    const storage = memoryStorage()
    resetCommandHistoryForTests(storage)
    rememberProjectCommand('project', 'first')
    storage.setItem(HISTORY_KEY, JSON.stringify({ project: ['from the pop-out', 'first'] }))
    rememberProjectCommand('project', 'third')
    expect(projectCommandHistory('project')).toEqual(['third', 'from the pop-out', 'first'])
  })

  test('storage that refuses writes keeps the history of this page load', () => {
    const storage = memoryStorage()
    resetCommandHistoryForTests({
      getItem: storage.getItem,
      setItem: () => {
        throw new Error('quota')
      },
    })
    rememberProjectCommand('project', 'first')
    rememberProjectCommand('project', 'second')
    expect(projectCommandHistory('project')).toEqual(['second', 'first'])
  })
})

describe('machines a workspace turned off', () => {
  test('the last account’s record is not saved again after a sign-out deleted it', () => {
    const storage = memoryStorage()
    const machines = createWorkspaceMachines(storage)
    machines.set('alice-workspace', 'ssh:alice-box', false)
    storage.removeItem(workspaceMachinesStorageKey)
    machines.set('bob-workspace', 'ssh:bob-box', false)
    expect(JSON.parse(storage.getItem(workspaceMachinesStorageKey)!)).toEqual({
      'bob-workspace': ['ssh:bob-box'],
    })
    expect(machines.uses('alice-workspace', 'ssh:alice-box')).toBe(true)
  })

  test('a choice another window saved is kept when this one saves', () => {
    const storage = memoryStorage()
    const main = createWorkspaceMachines(storage)
    const popOut = createWorkspaceMachines(storage)
    popOut.set('studio', 'ssh:one', false)
    main.set('studio', 'ssh:two', false)
    expect(JSON.parse(storage.getItem(workspaceMachinesStorageKey)!)).toEqual({
      studio: ['ssh:one', 'ssh:two'],
    })
  })
})
