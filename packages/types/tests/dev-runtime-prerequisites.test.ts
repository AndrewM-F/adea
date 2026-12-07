// adea#330 wire contract: `dev.prerequisites.*` bodies and the HostPrerequisiteReport reply decode
// strictly, install needs the person's approval, a paired machine may read at the read tier and
// act at the operate tier, and a mode is ready only when every required prerequisite is.
import { describe, expect, test } from 'bun:test'

import {
  decodeDevReply,
  decodeHostPrerequisiteReport,
  devOperationDecoders,
  devOperationDefinitions,
  prerequisiteModeReport,
  type PrerequisiteStatus,
} from '../src/dev-runtime'
import { peerDevTier } from '../src/peer-dev'

const now = '2026-12-06T12:00:00.000Z'

const status = (change: Partial<PrerequisiteStatus> & Pick<PrerequisiteStatus, 'id'>) =>
  ({
    state: 'missing',
    reason: 'not_installed',
    install: { available: true, source: 'winget' },
    job: { state: 'idle' },
    deferred: false,
    ...change,
  }) as PrerequisiteStatus

const report = (prerequisites: PrerequisiteStatus[]) => ({
  host: { platform: 'linux', arch: 'x64', osVersion: 'ubuntu 24.04' },
  observedAt: now,
  prerequisites,
  modes: [prerequisiteModeReport('worktree', prerequisites)],
})

describe('dev.prerequisites.* contract', () => {
  test('operations, capabilities and peer tiers', () => {
    expect(devOperationDefinitions['dev.prerequisites.status'].capabilities).toEqual([
      'dev.machine.read',
    ])
    for (const operation of [
      'dev.prerequisites.install',
      'dev.prerequisites.cancel',
      'dev.prerequisites.defer',
    ] as const) {
      expect(devOperationDefinitions[operation].capabilities).toEqual(['dev.machine.manage'])
      expect(peerDevTier(operation)).toBe('operate')
    }
    expect(peerDevTier('dev.prerequisites.status')).toBe('read')
  })

  test('install needs a known prerequisite and the approval flag', () => {
    const decode = devOperationDecoders['dev.prerequisites.install'].request
    expect(decode({ prerequisiteId: 'docker-sandboxes', approved: true })).toEqual({
      prerequisiteId: 'docker-sandboxes',
      approved: true,
    })
    expect(() => decode({ prerequisiteId: 'git' })).toThrow()
    expect(() => decode({ prerequisiteId: 'git', approved: false })).toThrow()
    expect(() => decode({ prerequisiteId: 'node', approved: true })).toThrow()
    expect(() => decode({ prerequisiteId: 'git', approved: true, command: 'rm' })).toThrow()
  })

  test('status, cancel and defer bodies', () => {
    expect(devOperationDecoders['dev.prerequisites.status'].request({})).toEqual({})
    expect(devOperationDecoders['dev.prerequisites.status'].request({ refresh: true })).toEqual({
      refresh: true,
    })
    expect(() => devOperationDecoders['dev.prerequisites.cancel'].request({})).toThrow()
    expect(() =>
      devOperationDecoders['dev.prerequisites.defer'].request({ prerequisiteId: 'gitbutler' })
    ).toThrow()
  })

  test('the reply decodes strictly', () => {
    const value = report([
      status({ id: 'git', state: 'ready', reason: undefined, version: '2.43.0' }),
      status({
        id: 'docker-sandboxes',
        job: { state: 'running', phase: 'downloading', percent: 40, startedAt: now },
        lastOutcome: { result: 'failed', at: now, message: 'brew failed' },
      }),
    ])
    const clean = JSON.parse(JSON.stringify(value))
    expect(decodeHostPrerequisiteReport(clean)).toEqual(clean)
    const reply = decodeDevReply({
      schemaVersion: 1,
      operation: 'dev.prerequisites.status',
      requestId: '00000000-0000-4000-8000-000000000004',
      ok: true,
      value: clean,
      observedAt: now,
    })
    expect(reply.ok).toBe(true)
    const bad = (change: (copy: typeof clean) => void) => {
      const copy = structuredClone(clean)
      change(copy)
      return () => decodeHostPrerequisiteReport(copy)
    }
    expect(bad((copy) => (copy.prerequisites[0].state = 'installed'))).toThrow()
    expect(bad((copy) => (copy.prerequisites[0].reason = 'not_installed'))).toThrow()
    expect(bad((copy) => (copy.prerequisites[1].job.percent = 140))).toThrow()
    expect(bad((copy) => (copy.prerequisites[1].install.docsUrl = 'http://x.test'))).toThrow()
    expect(bad((copy) => (copy.prerequisites[1].extra = 1))).toThrow()
    expect(bad((copy) => copy.prerequisites.push(copy.prerequisites[0]))).toThrow()
    expect(bad((copy) => (copy.host.platform = 'beos'))).toThrow()
  })
})

const ready = (id: PrerequisiteStatus['id']) => status({ id, state: 'ready', reason: undefined })
const sbx = (change: Partial<PrerequisiteStatus>) =>
  prerequisiteModeReport('sandbox', [status({ id: 'docker-sandboxes', ...change })]).readiness

describe('mode readiness', () => {
  test('ready only when every required prerequisite is ready', () => {
    expect(prerequisiteModeReport('worktree', [ready('git')]).readiness).toBe('ready')
    expect(prerequisiteModeReport('worktree', [status({ id: 'git' })])).toMatchObject({
      readiness: 'needs_setup',
      blocking: ['git'],
    })
    // Absent counts as missing.
    expect(prerequisiteModeReport('sandbox', [ready('git')]).readiness).toBe('needs_setup')
  })

  test('Local needs nothing; GitButler and Git only recommend', () => {
    const local = prerequisiteModeReport('local', [
      status({ id: 'gitbutler', state: 'unsupported', reason: 'platform' }),
    ])
    expect(local).toMatchObject({
      readiness: 'ready',
      required: [],
      recommended: ['git', 'gitbutler'],
    })
  })

  test('the worst required state wins, and a deferral is never ready', () => {
    expect(sbx({ state: 'unsupported', reason: 'os_version' })).toBe('unsupported')
    expect(sbx({ job: { state: 'running', phase: 'installing', startedAt: now } })).toBe(
      'installing'
    )
    expect(sbx({ state: 'failed', reason: 'install_failed' })).toBe('failed')
    expect(sbx({ deferred: true })).toBe('deferred')
    expect(sbx({ state: 'action_required', reason: 'sign_in' })).toBe('needs_setup')
  })
})
