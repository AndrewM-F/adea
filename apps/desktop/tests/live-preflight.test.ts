import { describe, expect, test } from 'bun:test'

import {
  ensureTargetTracking,
  liveInstanceRunning,
  lockfileState,
  overrideDrift,
  parseProcessTable,
  reapProcesses,
  recordLockfile,
  runPreflight,
  staleInstancePids,
  targetTracking,
  updateWorkspace,
} from '../scripts/live-preflight.mjs'

/** A fake command runner that records calls and answers from a table. */
function fakeRun(answers = {}) {
  const calls = []
  const run = (command, args, _cwd) => {
    calls.push([command, ...(args ?? [])].join(' '))
    const key = `${command} ${(args ?? []).join(' ')}`.trim()
    const answer = answers[key] ?? answers[command]
    if (answer === undefined) return { status: 0, output: '' }
    if (typeof answer === 'string') return { status: 0, output: answer }
    return answer
  }
  return { run, calls }
}

const psTable = (...rows) =>
  rows.map(([pid, ppid, command]) => `${pid} ${ppid} ${command}`).join('\n')

const SHELL =
  '/Applications/ADEs/Adea (Dev).app/Contents/MacOS/bun /Applications/ADEs/Adea (Dev).app/Contents/MacOS/../Resources/main.js'
const HELPER =
  '/Applications/ADEs/Adea (Dev).app/Contents/Resources/app/herdr-core/herdr-core serve'

describe('developer app preflight', () => {
  describe('target tracking', () => {
    test('an untracked branch is reported as such', () => {
      const { run } = fakeRun({ 'git rev-parse --abbrev-ref main@{upstream}': { status: 128 } })
      expect(targetTracking({ run, checkout: '/repo' })).toEqual({ tracked: false })
    })

    test('a tracked branch reports its upstream', () => {
      const { run } = fakeRun({ 'git rev-parse --abbrev-ref main@{upstream}': 'origin/main\n' })
      expect(targetTracking({ run, checkout: '/repo' })).toEqual({
        tracked: true,
        upstream: 'origin/main',
      })
    })

    test('tracking is set only when missing — this is what lets but pull fetch', () => {
      const untracked = fakeRun({
        'git rev-parse --abbrev-ref main@{upstream}': { status: 128 },
      })
      const logs = []
      const result = ensureTargetTracking({
        run: untracked.run,
        checkout: '/repo',
        log: (line) => logs.push(line),
      })
      expect(result).toEqual({ changed: true, upstream: 'origin/main' })
      expect(untracked.calls).toContain('git branch --set-upstream-to origin/main main')
      expect(logs.join('\n')).toContain('now tracks origin/main')

      const tracked = fakeRun({ 'git rev-parse --abbrev-ref main@{upstream}': 'origin/main\n' })
      expect(ensureTargetTracking({ run: tracked.run, checkout: '/repo', log: () => {} })).toEqual({
        changed: false,
        upstream: 'origin/main',
      })
      expect(tracked.calls.some((call) => call.startsWith('git branch --set-upstream-to'))).toBe(
        false
      )
    })

    test('a branch that cannot be pointed at the remote is left alone and reported', () => {
      const { run } = fakeRun({
        'git rev-parse --abbrev-ref main@{upstream}': { status: 128 },
        'git branch --set-upstream-to origin/main main': {
          status: 1,
          output: 'error: the requested upstream branch does not exist',
        },
      })
      const logs = []
      const result = ensureTargetTracking({
        run,
        checkout: '/repo',
        log: (line) => logs.push(line),
      })
      expect(result.changed).toBe(false)
      expect(logs.join('\n')).toContain('does not exist')
    })
  })

  describe('workspace update', () => {
    test('pull is always attempted and success is logged', () => {
      const { run, calls } = fakeRun({
        'but pull --check': '',
        'but pull': 'Rebase successful',
      })
      const logs = []
      const result = updateWorkspace({
        run,
        checkout: '/repo',
        log: (line) => logs.push(line),
      })
      expect(result.applied).toBe(true)
      expect(calls).toContain('but pull --check')
      expect(calls).toContain('but pull')
      expect(logs.join('\n')).toContain('workspace updated')
    })

    test('a failed pull builds what is checked out and says why', () => {
      const { run } = fakeRun({
        'but pull --check': '',
        'but pull': { status: 1, output: 'conflict in package.json\nmore detail' },
      })
      const logs = []
      const result = updateWorkspace({
        run,
        checkout: '/repo',
        log: (line) => logs.push(line),
      })
      expect(result.applied).toBe(false)
      expect(logs.join('\n')).toContain('conflict in package.json')
    })
  })

  describe('stale instances', () => {
    test('the process table is parsed into pids, parents and commands', () => {
      expect(parseProcessTable(psTable([1, 0, '/sbin/launchd'], [42, 1, 'thing']))).toEqual([
        { pid: 1, ppid: 0, command: '/sbin/launchd' },
        { pid: 42, ppid: 1, command: 'thing' },
      ])
    })

    test('helpers of a dead instance are reaped, a running shell is left alone', () => {
      const dead = parseProcessTable(psTable([700, 1, HELPER], [701, 1, 'unrelated']))
      expect(staleInstancePids(dead)).toEqual([700])

      const alive = parseProcessTable(psTable([600, 1, SHELL], [700, 600, HELPER]))
      expect(staleInstancePids(alive)).toEqual([])
    })

    test('a running instance is reported as running', () => {
      const alive = fakeRun({ ps: psTable([600, 1, SHELL]) })
      expect(liveInstanceRunning({ run: alive.run, checkout: '/repo' })).toBe(true)
      const dead = fakeRun({ ps: psTable([700, 1, HELPER]) })
      expect(liveInstanceRunning({ run: dead.run, checkout: '/repo' })).toBe(false)
    })

    test('reaping is idempotent and tolerates already-dead pids', () => {
      const signalled = []
      const killed = reapProcesses({
        pids: [10, 11],
        kill: (pid, signal) => {
          if (pid === 11) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
          signalled.push([pid, signal])
        },
      })
      expect(killed).toEqual([10])
      expect(signalled).toEqual([[10, 'SIGTERM']])
    })
  })

  describe('dependencies', () => {
    test('no lockfile means nothing to install', () => {
      expect(
        lockfileState({
          lockfilePath: '/repo/bun.lock',
          markerPath: '/data/m',
          exists: () => false,
        })
      ).toEqual({
        changed: false,
        hash: undefined,
        source: 'no-lockfile',
      })
    })

    test('the marker decides when it exists', () => {
      const withMarker = (marker, lockfile = '{}') =>
        lockfileState({
          lockfilePath: '/repo/bun.lock',
          markerPath: '/data/marker',
          nodeModulesPath: '/repo/node_modules',
          read: (path) => (String(path).includes('marker') ? marker : lockfile),
          exists: () => true,
          stat: () => ({ mtimeMs: 0 }),
        })

      // Any marker value that is not this lockfile's hash means the lockfile moved on.
      expect(withMarker('stale-hash')).toMatchObject({ changed: true, source: 'marker' })
    })

    test('without a marker the install stamp decides, not the folder', () => {
      const call = (installStampTime, lockTime) =>
        lockfileState({
          lockfilePath: '/repo/bun.lock',
          markerPath: '/data/marker',
          nodeModulesPath: '/repo/node_modules',
          read: () => '{}',
          exists: (path) => !String(path).includes('marker'),
          stat: (path) => ({
            mtimeMs: String(path).includes('.bun') ? installStampTime : lockTime,
          }),
        })

      // Installed after the lockfile changed → current.
      expect(call(300, 100)).toMatchObject({ changed: false, source: 'mtime' })
      // Lockfile changed after the install → install needed.
      expect(call(100, 300)).toMatchObject({ changed: true, source: 'mtime' })
      // No node_modules at all → install needed.
      expect(
        lockfileState({
          lockfilePath: '/repo/bun.lock',
          markerPath: '/data/marker',
          nodeModulesPath: '/repo/node_modules',
          read: () => '{}',
          exists: (path) => String(path).includes('lockfile') || String(path).includes('bun.lock'),
          stat: () => ({ mtimeMs: 0 }),
        })
      ).toMatchObject({ changed: true, source: 'not-installed' })
    })

    test('recording writes the hash for the next launch', () => {
      const writes = []
      expect(
        recordLockfile({
          markerPath: '/data/m',
          hash: 'abc',
          write: (...args) => writes.push(args),
        })
      ).toBe(true)
      expect(writes[0][1]).toBe('abc\n')
      expect(recordLockfile({ markerPath: '/data/m', hash: undefined, write: () => {} })).toBe(
        false
      )
    })
  })

  describe('dependency overrides', () => {
    test('a matching exact pin is not drift', () => {
      expect(
        overrideDrift({ overrides: { zod: '4.6.7' }, installedVersion: () => '4.6.7' })
      ).toEqual([])
    })

    test('a stray directory that disagrees with the pin is drift', () => {
      expect(
        overrideDrift({ overrides: { zod: '4.6.7' }, installedVersion: () => '4.3.6' })
      ).toEqual([{ name: 'zod', pinned: '4.6.7', installed: '4.3.6' }])
    })

    test('range pins and unhoisted packages are skipped', () => {
      const drift = overrideDrift({
        overrides: { zod: '4.6.7', esbuild: '^0.28.0', uuid: '^14.0.0' },
        installedVersion: (name) => (name === 'esbuild' ? '0.27.0' : undefined),
      })
      expect(drift).toEqual([])
    })
  })

  describe('ordering', () => {
    test('tracking is fixed before the pull, and install runs only on drift', () => {
      const { run, calls } = fakeRun({
        'git rev-parse --abbrev-ref main@{upstream}': { status: 128 },
        ps: psTable([700, 1, HELPER]),
        'but pull --check': '',
        'but pull': 'Rebase successful',
        'bun install': '',
      })
      const result = runPreflight({
        run,
        checkout: '/repo',
        dataDir: '/data',
        log: () => {},
        kill: () => {},
      })
      const trackingAt = calls.indexOf('git branch --set-upstream-to origin/main main')
      const pullAt = calls.indexOf('but pull')
      expect(trackingAt).toBeGreaterThanOrEqual(0)
      expect(pullAt).toBeGreaterThan(trackingAt)
      expect(result.tracking.changed).toBe(true)
      expect(result.workspace.applied).toBe(true)
      expect(result.reaped).toEqual([700])
    })
  })
})
