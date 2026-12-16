import { describe, expect, test } from 'bun:test'

import {
  decodeProjectActionRun,
  decodeProjectActionRuns,
  decodeProjectActionSet,
  devOperationDecoders,
  devOperationDefinitions,
} from '../src/dev-runtime'

const digest = 'a'.repeat(64)
const worktreeId = '00000000-0000-4000-8000-0000000000aa'

const set = {
  worktreeId,
  projectId: 'project-1',
  repoId: 'repo-1',
  manifest: { state: 'valid', version: 1, digest },
  actions: [
    {
      id: 'dev',
      label: 'Start the dev server',
      kind: 'dev',
      argv: ['bun', 'run', 'dev'],
      cwd: '',
      envKeys: ['PORT'],
      digest,
      approval: 'approved',
      isDefault: true,
      disabled: false,
    },
  ],
  worktreeSetup: { actionIds: ['install'], digest, approval: 'changed', enabled: false },
  overrides: { defaultActionIds: [], disabledActionIds: [], worktreeSetup: 'repository' },
}

const run = {
  id: 'run-1',
  worktreeId,
  actionId: 'dev',
  actionDigest: digest,
  label: 'Start the dev server',
  kind: 'dev',
  state: 'failed',
  exitCode: 1,
  startedAt: '2026-12-15T10:00:00.000Z',
  endedAt: '2026-12-15T10:00:01.000Z',
  truncated: false,
  log: 'boom\n',
  failure: 'exited with 1',
}

describe('project action operations (adea#396)', () => {
  test('bind a worktree and take the capabilities their effect needs', () => {
    expect(devOperationDefinitions['dev.action.list']).toMatchObject({
      capabilities: ['dev.worktree.read'],
      resource: { kind: 'worktree', idField: 'worktreeId' },
    })
    for (const operation of [
      'dev.action.approve',
      'dev.action.configure',
      'dev.action.run',
      'dev.action.cancel',
    ] as const)
      expect(devOperationDefinitions[operation].capabilities).toEqual(['dev.worktree.manage'])
  })

  test('request bodies are strict', () => {
    const runOp = devOperationDecoders['dev.action.run']
    expect(runOp.request({ worktreeId, actionId: 'dev', actionDigest: digest })).toEqual({
      worktreeId,
      actionId: 'dev',
      actionDigest: digest,
    })
    expect(() => runOp.request({ worktreeId, actionId: 'dev', actionDigest: 'nope' })).toThrow()
    expect(() =>
      runOp.request({ worktreeId, actionId: 'dev', actionDigest: digest, argv: ['sh'] })
    ).toThrow()
    const approve = devOperationDecoders['dev.action.approve']
    expect(() =>
      approve.request({
        worktreeId,
        manifestDigest: digest,
        actionIds: Array.from({ length: 33 }, () => 'x'),
      })
    ).toThrow()
    const configure = devOperationDecoders['dev.action.configure']
    expect(() =>
      configure.request({
        worktreeId,
        defaultActionIds: [],
        disabledActionIds: [],
        worktreeSetup: 'always',
      })
    ).toThrow()
  })

  test('replies decode strictly', () => {
    expect(decodeProjectActionSet(set)).toEqual(set as never)
    expect(() => decodeProjectActionSet({ ...set, extra: true })).toThrow('unknown key')
    expect(() =>
      decodeProjectActionSet({ ...set, actions: [{ ...set.actions[0], approval: 'maybe' }] })
    ).toThrow()
    expect(() =>
      decodeProjectActionSet({ ...set, manifest: { state: 'invalid', problems: [] }, actions: [] })
    ).not.toThrow()
    expect(decodeProjectActionRun(run)).toEqual(run as never)
    expect(() => decodeProjectActionRun({ ...run, state: 'paused' })).toThrow()
    expect(() => decodeProjectActionRun({ ...run, log: 'x'.repeat(64 * 1024 + 1) })).toThrow()
    expect(decodeProjectActionRuns([run, run])).toHaveLength(2)
    expect(() => decodeProjectActionRuns(Array.from({ length: 21 }, () => run))).toThrow()
  })
})
