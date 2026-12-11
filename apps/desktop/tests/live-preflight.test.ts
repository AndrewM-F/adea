import { describe, expect, test } from 'bun:test'

import {
  bundlePids,
  changedFileProblems,
  mainWorktreeState,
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
} from '../scripts/live-preflight.ts'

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
  '/Applications/ADEs/Adea (Dev).app/Contents/Resources/app/herdr-core/herdr-core connect'
/** The runner owns an instance; without one, whatever the bundle runs is left over. */
const RUNNER = '/repo/apps/desktop/scripts/live.ts --hosted'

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

    test('a running runner means nothing is stale', () => {
      expect(
        staleInstancePids(
          parseProcessTable(psTable([700, 1, RUNNER], [701, 700, SHELL], [702, 701, HELPER]))
        )
      ).toEqual([])
      expect(
        liveInstanceRunning({
          run: fakeRun({ ps: psTable([700, 1, RUNNER]) }).run,
          checkout: '/repo',
        })
      ).toBe(true)
    })

    test('a shell without its runner is left over, and is reaped with the helpers', () => {
      const rows = parseProcessTable(psTable([701, 1, SHELL], [702, 701, HELPER]))
      expect(staleInstancePids(rows)).toEqual([701, 702])
      const { run } = fakeRun({ ps: psTable([701, 1, SHELL], [702, 701, HELPER]) })
      expect(liveInstanceRunning({ run, checkout: '/repo' })).toBe(false)
    })

    test('leaves durable Herdr processes running when the shell is gone', () => {
      const durable = HELPER.replace(/ connect$/, '')
      const table = psTable(
        [701, 1, SHELL],
        [702, 701, HELPER],
        [703, 1, durable + ' serve'],
        [704, 1, durable + ' hold'],
        [705, 1, durable + '.exe hold --fixture']
      )
      expect(staleInstancePids(parseProcessTable(table))).toEqual([701, 702])
      expect(bundlePids({ run: fakeRun({ ps: table }).run, checkout: '/repo' })).toEqual([701, 702])
    })

    test('a runner belonging to this process is not a second instance', () => {
      const { run } = fakeRun({ ps: psTable([process.pid, 1, RUNNER]) })
      expect(liveInstanceRunning({ run, checkout: '/repo' })).toBe(false)
    })

    test('the launcher wrapper that started this runner is not a second instance', () => {
      const wrapper = '/repo/apps/desktop/scripts/live-main.ts --hosted'
      const { run } = fakeRun({ ps: psTable([700, 1, wrapper], [process.pid, 700, RUNNER]) })
      expect(liveInstanceRunning({ run, checkout: '/repo', parentPid: 700 })).toBe(false)
    })

    test('another live runner is still seen past the wrapper that started this one', () => {
      const wrapper = '/repo/apps/desktop/scripts/live-main.ts --hosted'
      const { run } = fakeRun({
        ps: psTable(
          [600, 1, wrapper],
          [601, 600, RUNNER],
          [700, 1, wrapper],
          [process.pid, 700, RUNNER]
        ),
      })
      expect(liveInstanceRunning({ run, checkout: '/repo', parentPid: 700 })).toBe(true)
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

  describe('checkout syntax gate', () => {
    const lintOutput = (...lines: string[]) => lines.join('\n')

    test('a duplicate declaration is reported, a style rule is not', () => {
      const run = (command: string, _args: string[]) =>
        command === 'git'
          ? { status: 0, output: 'packages/workspace-ui/src/home-settings.ts\nREADME.md\n' }
          : {
              status: 1,
              output: lintOutput(
                'packages/workspace-ui/src/home-settings.ts:78:9: error: Identifier `HEX_COLOR` has already been declared',
                'packages/workspace-ui/src/home-settings.ts:12:3: error: eslint(no-unused-vars): unused'
              ),
            }
      expect(changedFileProblems({ run, checkout: '/tmp' })).toEqual([
        {
          file: 'packages/workspace-ui/src/home-settings.ts',
          line: 78,
          message: 'Identifier `HEX_COLOR` has already been declared',
        },
      ])
    })

    test('mismatched JSX is reported', () => {
      const run = (command: string) =>
        command === 'git'
          ? { status: 0, output: 'packages/dev-view/src/usage-app/app.tsx\n' }
          : {
              status: 1,
              output: lintOutput(
                "packages/dev-view/src/usage-app/app.tsx:431:15: error: Expected corresponding JSX closing tag for 'Match'."
              ),
            }
      expect(changedFileProblems({ run, checkout: '/tmp' })[0]).toMatchObject({ line: 431 })
    })

    test('a clean checkout reports nothing, and non-code files are not linted', () => {
      const calls: string[][] = []
      const run = (command: string, args: string[]) => {
        calls.push([command, ...args])
        return command === 'git' ? { status: 0, output: 'README.md\n' } : { status: 0, output: '' }
      }
      expect(changedFileProblems({ run, checkout: '/tmp' })).toEqual([])
      expect(calls.map((call) => call[0])).toEqual(['git'])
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

  describe('launcher exit', () => {
    test('every bundle pid is reaped on exit, and none is stale while a runner lives', () => {
      const live = psTable(
        [700, 1, '/repo/apps/desktop/scripts/live.ts'],
        [701, 700, SHELL],
        [702, 701, HELPER],
        [900, 1, '/Applications/Adea.app/Contents/MacOS/bun']
      )
      expect(bundlePids({ run: fakeRun({ ps: live }).run, checkout: '/repo' })).toEqual([701, 702])
      // While the runner lives, nothing of the instance is considered left over.
      expect(staleInstancePids(parseProcessTable(live))).toEqual([])

      // Without it, the detached shell and its helpers are exactly what must not survive.
      const orphaned = psTable([701, 1, SHELL], [702, 701, HELPER])
      expect(staleInstancePids(parseProcessTable(orphaned))).toEqual([701, 702])
    })

    test("the launcher app, which shares the bundle's name, is never reaped", () => {
      // The applet and its supervisor live in /Applications/ADEs/Adea (Dev).app too. Reaping them
      // on the runner's exit killed the supervisor that should start the runner again.
      const rows = psTable(
        [600, 1, '/Applications/ADEs/Adea (Dev).app/Contents/MacOS/applet'],
        [650, 1, '/bin/zsh -l /Applications/ADEs/Adea (Dev).app/Contents/Resources/run-dev.sh'],
        [660, 1, '/bin/zsh -l /Applications/ADEs/Adea (Dev).app/Contents/MacOS/developer-app'],
        [700, 650, '/repo/apps/desktop/scripts/live.ts'],
        [701, 700, SHELL],
        [702, 701, HELPER]
      )
      expect(bundlePids({ run: fakeRun({ ps: rows }).run, checkout: '/repo' })).toEqual([701, 702])
      const orphaned = psTable(
        [650, 1, '/bin/zsh -l /Applications/ADEs/Adea (Dev).app/Contents/Resources/run-dev.sh'],
        [701, 1, SHELL]
      )
      expect(staleInstancePids(parseProcessTable(orphaned))).toEqual([701])
    })
  })

  describe('main worktree', () => {
    test('reports absence, head, local edits and distance from origin/main', () => {
      const absent = mainWorktreeState({
        run: () => ({ status: 1, output: '' }),
        worktreePath: '/nope',
      })
      expect(absent).toEqual({ exists: false })

      const run = (command: string, args: string[]) => {
        const key = [command, ...args].join(' ')
        if (key === 'git rev-parse --short HEAD') return { status: 0, output: 'abc1234\n' }
        if (key === 'git status --porcelain') return { status: 0, output: '' }
        if (key === 'git rev-list --count HEAD..origin/main') return { status: 0, output: '2\n' }
        if (key === 'git rev-list --count origin/main..HEAD') return { status: 0, output: '0\n' }
        return { status: 1, output: '' }
      }
      expect(mainWorktreeState({ run, worktreePath: process.cwd() })).toEqual({
        exists: true,
        readable: true,
        head: 'abc1234',
        dirty: false,
        behind: 2,
        ahead: 0,
      })
    })
  })

  describe('single instance', () => {
    test('a live instance is left alone: no pull, no reap, no install', () => {
      const { run, calls } = fakeRun({
        ps: psTable([700, 1, RUNNER], [701, 700, SHELL], [702, 701, HELPER]),
        'git rev-parse --abbrev-ref main@{upstream}': 'origin/main',
        'but pull --check': 'Up to date',
        'but pull': '',
        'bun install': '',
      })
      const result = runPreflight({
        run,
        checkout: '/repo',
        dataDir: '/data',
        log: () => {},
        kill: () => {},
      })
      expect(result.alreadyRunning).toBe(true)
      expect(result.reaped).toEqual([])
      expect(calls.filter((call) => call.startsWith('but '))).toEqual([])
      expect(calls.filter((call) => call.startsWith('bun install'))).toEqual([])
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
