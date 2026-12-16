import { describe, expect, test } from 'bun:test'

import type {
  ProjectAction,
  ProjectActionRun,
  ProjectActionSet,
} from '../../../packages/types/src/dev-runtime'
import {
  actionStatus,
  anyRunning,
  commandPreview,
  groupActions,
  keepSelection,
  latestRuns,
} from '../src/project-actions/project-actions-model'

const digest = 'b'.repeat(64)

function action(overrides: Partial<ProjectAction> = {}): ProjectAction {
  return {
    id: 'dev',
    label: 'Start the dev server',
    kind: 'dev',
    argv: ['bun', 'run', 'dev'],
    cwd: '',
    envKeys: [],
    digest,
    approval: 'approved',
    isDefault: false,
    disabled: false,
    ...overrides,
  }
}

function run(overrides: Partial<ProjectActionRun> = {}): ProjectActionRun {
  return {
    id: 'r1',
    worktreeId: 'w',
    actionId: 'dev',
    actionDigest: digest,
    label: 'Start the dev server',
    kind: 'dev',
    state: 'completed',
    startedAt: '2026-12-15T10:00:00.000Z',
    truncated: false,
    log: '',
    ...overrides,
  }
}

describe('project actions model', () => {
  test('previews argv the way a person would type it, never as something to run', () => {
    expect(commandPreview(['bun', 'run', 'dev'])).toBe('bun run dev')
    expect(commandPreview(['git', 'commit', '-m', "it's done"])).toBe(
      "git commit -m 'it'\\''s done'"
    )
    expect(commandPreview(['echo', 'a b'])).toBe("echo 'a b'")
  })

  test('status puts what blocks a run first, then the last run', () => {
    expect(actionStatus(action({ approval: 'required' }), undefined)).toMatchObject({
      label: 'Needs approval',
      tone: 'warning',
    })
    expect(actionStatus(action({ approval: 'changed' }), run()).label).toBe('Changed')
    expect(actionStatus(action({ disabled: true }), undefined).label).toBe('Off')
    expect(actionStatus(action(), run({ state: 'running' })).label).toBe('Running')
    expect(actionStatus(action(), run({ state: 'failed', failure: 'exited with 2' }))).toEqual({
      label: 'Failed',
      tone: 'danger',
      detail: 'exited with 2',
    })
    expect(actionStatus(action(), run()).label).toBe('Done')
    expect(actionStatus(action({ isDefault: true }), undefined).label).toBe('Default')
    expect(actionStatus(action(), undefined).label).toBe('Ready')
  })

  test('groups by kind in a fixed order and keeps the newest run per action', () => {
    const groups = groupActions([
      action({ id: 't', kind: 'test' }),
      action({ id: 's', kind: 'setup' }),
      action({ id: 'd' }),
    ])
    expect(groups.map((group) => group.label)).toEqual(['Setup', 'Dev', 'Test'])
    const latest = latestRuns([run({ id: 'new' }), run({ id: 'old' })])
    expect(latest.get('dev')?.id).toBe('new')
    expect(anyRunning([run(), run({ state: 'running' })])).toBe(true)
    expect(anyRunning([run()])).toBe(false)
  })

  test('selection survives a reload, else falls to the default action', () => {
    const set = {
      actions: [action({ id: 'a' }), action({ id: 'b', isDefault: true })],
    } as unknown as ProjectActionSet
    expect(keepSelection(set, 'a')).toBe('a')
    expect(keepSelection(set, 'gone')).toBe('b')
    expect(keepSelection(undefined, 'a')).toBeUndefined()
  })
})
