// What ADEA finds and runs on an SSH machine (adea#349): the scan script and the stale OpenCode
// cleanup, run for real with /bin/sh against a private HOME and a stand-in /proc, and the launch
// refusal through the terminal targets with a fake machine. No machine, no ssh.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HARNESS_FAMILIES,
  HARNESS_SCRIPT,
  parseHarnessScan,
  STALE_OPENCODE_SCRIPT,
  VERSION_PROBED_FAMILIES,
  type Machines,
} from '../shell/src/herdr-core/machines'
import { machineTerminalTargets } from '../shell/src/dev-runtime/machines/register'
import type { MachineRoots } from '../shell/src/herdr-core/machine-roots'

const made: string[] = []
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-harness-scan-'))
  made.push(dir)
  return dir
}

function program(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** Runs the scan as Core runs it on a machine: `/bin/sh -c <script> sh <families...>`. */
function scan(home: string, probe: readonly string[]) {
  const result = spawnSync('/bin/sh', ['-c', HARNESS_SCRIPT, 'sh', ...probe], {
    env: { HOME: home, PATH: `${join(home, 'bin')}:/usr/bin:/bin` },
    encoding: 'utf8',
  })
  expect(result.status).toBe(0)
  return parseHarnessScan(result.stdout)
}

const hasTimeout = spawnSync('/bin/sh', ['-c', 'command -v timeout']).status === 0

describe('harness scan on a machine (adea#349)', () => {
  test('a launcher whose package is missing is found but marked as needing repair', () => {
    const home = tempDir()
    mkdirSync(join(home, 'bin'))
    program(join(home, 'bin', 'claude'), 'echo "2.1.0 (Claude Code)"')
    program(
      join(home, 'bin', 'codex'),
      'echo "Error: this CLI has no complete local package" >&2\nexit 1'
    )
    const found = scan(home, VERSION_PROBED_FAMILIES)
    expect(found.map((harness) => harness.family)).toEqual([...HARNESS_FAMILIES])
    expect(found.find((harness) => harness.family === 'claude')).toEqual({
      family: 'claude',
      path: join(home, 'bin', 'claude'),
    })
    const codex = found.find((harness) => harness.family === 'codex')!
    expect(codex.path).toBe(join(home, 'bin', 'codex'))
    if (hasTimeout) expect(codex.problem).toBe('Error: this CLI has no complete local package')
    expect(found.find((harness) => harness.family === 'gemini')).toEqual({
      family: 'gemini',
      path: null,
    })
  })

  test('without a probe nothing is run: a scan only finds files', () => {
    const home = tempDir()
    mkdirSync(join(home, 'bin'))
    const ran = join(home, 'ran')
    program(join(home, 'bin', 'codex'), `touch ${ran}\nexit 1`)
    const codex = scan(home, []).find((harness) => harness.family === 'codex')!
    expect(codex).toEqual({ family: 'codex', path: join(home, 'bin', 'codex') })
    expect(spawnSync('test', ['-e', ran]).status).toBe(1)
  })

  test('parsing keeps one printable line and ignores a problem for a harness not found', () => {
    const parsed = parseHarnessScan(
      [
        'F codex /home/me/.local/bin/codex',
        'X codex \u001b[31mmissing @openai/codex-linux-x64\u001b[0m',
        'X gemini broken',
        'F claude relative/claude',
        'X opencode',
        'F opencode /usr/bin/opencode',
      ].join('\n')
    )
    expect(parsed.find((harness) => harness.family === 'codex')).toEqual({
      family: 'codex',
      path: '/home/me/.local/bin/codex',
      problem: 'missing @openai/codex-linux-x64',
    })
    expect(parsed.find((harness) => harness.family === 'gemini')).toEqual({
      family: 'gemini',
      path: null,
    })
    // Only an absolute path is ever run.
    expect(parsed.find((harness) => harness.family === 'claude')?.path).toBeNull()
    expect(parsed.find((harness) => harness.family === 'opencode')?.problem).toBe(
      'it exited with an error when asked for its version'
    )
  })
})

/** A stand-in /proc entry for a real process, so the script's kill reaches that process only. */
function procEntry(
  proc: string,
  pid: number,
  entry: { argv: readonly string[]; ppid: number; env: readonly string[]; uid?: number }
) {
  const dir = join(proc, String(pid))
  mkdirSync(dir, { recursive: true })
  const uid = entry.uid ?? process.getuid!()
  writeFileSync(join(dir, 'status'), `Name:\tx\nPPid:\t${entry.ppid}\nUid:\t${uid}\t${uid}\n`)
  writeFileSync(join(dir, 'cmdline'), `${entry.argv.join('\0')}\0`)
  writeFileSync(join(dir, 'environ'), `${entry.env.join('\0')}\0`)
}

function sleeper(): ChildProcess {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' })
  children.push(child)
  return child
}

const exited = (child: ChildProcess) =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(true)
    else {
      const timer = setTimeout(() => resolve(false), 3_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    }
  })

function clean(proc: string): readonly string[] {
  const result = spawnSync('/bin/sh', ['-c', STALE_OPENCODE_SCRIPT, 'sh', proc], {
    encoding: 'utf8',
  })
  expect(result.status).toBe(0)
  return result.stdout.split('\n').filter(Boolean)
}

const SERVER = ['/home/me/.opencode/bin/opencode', 'serve', '--service', '--port', '49374']

describe('stale OpenCode servers (adea#349)', () => {
  test('an orphaned server an ADEA terminal started is ended when no client uses it', async () => {
    const proc = tempDir()
    const stale = sleeper()
    const theirs = sleeper()
    const handedToSystemd = sleeper()
    procEntry(proc, stale.pid!, { argv: SERVER, ppid: 1, env: ['ADEA_PROFILE=q336'] })
    // Started outside ADEA: not ours to end.
    procEntry(proc, theirs.pid!, { argv: SERVER, ppid: 1, env: ['HOME=/home/me'] })
    // Handed to the user's systemd instead of init (a desktop session).
    procEntry(proc, 400_000, { argv: ['/usr/lib/systemd/systemd', '--user'], ppid: 1, env: [] })
    writeFileSync(join(proc, '400000', 'comm'), 'systemd\n')
    procEntry(proc, handedToSystemd.pid!, {
      argv: SERVER,
      ppid: 400_000,
      env: ['ADEA_PROFILE=default'],
    })
    const lines = clean(proc)
    expect(lines.toSorted()).toEqual(
      [`K ${stale.pid}`, `K ${handedToSystemd.pid}`].toSorted() as string[]
    )
    expect(await exited(stale)).toBe(true)
    expect(await exited(handedToSystemd)).toBe(true)
    expect(theirs.exitCode).toBeNull()
    expect(theirs.signalCode).toBeNull()
  })

  test('nothing is ended while a client runs, a parent lives, or it is someone else’s', () => {
    const withClient = tempDir()
    const server = sleeper()
    const client = sleeper()
    procEntry(withClient, server.pid!, { argv: SERVER, ppid: 1, env: ['ADEA_PROFILE=q336'] })
    procEntry(withClient, client.pid!, {
      argv: ['opencode', '/srv/proj'],
      ppid: 4242,
      env: ['ADEA_PROFILE=q336'],
    })
    expect(clean(withClient)).toEqual([])

    const withParent = tempDir()
    procEntry(withParent, server.pid!, { argv: SERVER, ppid: 4242, env: ['ADEA_PROFILE=q336'] })
    expect(clean(withParent)).toEqual([])

    const otherUser = tempDir()
    procEntry(otherUser, server.pid!, {
      argv: SERVER,
      ppid: 1,
      env: ['ADEA_PROFILE=q336'],
      uid: process.getuid!() + 1,
    })
    expect(clean(otherUser)).toEqual([])
    expect(server.exitCode).toBeNull()
    expect(server.signalCode).toBeNull()
  })

  test('with no proc directory it ends nothing', () => {
    expect(clean(join(tempDir(), 'missing'))).toEqual([])
  })
})

describe('starting a harness on a machine', () => {
  function targets(harness: { path: string | null; problem?: string }) {
    const cleared: string[] = []
    const probes: (readonly string[] | undefined)[] = []
    const machines = {
      async harnesses(_name: string, probe?: readonly string[]) {
        probes.push(probe)
        return HARNESS_FAMILIES.map((family) =>
          family === 'codex' || family === 'opencode'
            ? { family, ...harness }
            : { family, path: null }
        )
      },
      async clearStaleOpencode(name: string) {
        cleared.push(name)
        return [150612]
      },
    } as unknown as Machines
    const roots = { roots: () => [] } as unknown as MachineRoots
    return {
      resolve: machineTerminalTargets({ machines, roots }).resolveMachineHarness,
      cleared,
      probes,
    }
  }

  test('a harness that needs repair is refused with its own words, not started', async () => {
    const { resolve, probes } = targets({
      path: '/home/me/.local/bin/codex',
      problem: 'this CLI has no complete local package',
    })
    await expect(resolve('vm103', 'codex')).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: 'codex on vm103 needs to be reinstalled: this CLI has no complete local package',
    })
    expect(probes).toEqual([['codex']])
  })

  test('OpenCode clears a stale server on the machine before it starts', async () => {
    const { resolve, cleared } = targets({ path: '/home/me/.opencode/bin/opencode' })
    expect(await resolve('vm103', 'opencode')).toBe('/home/me/.opencode/bin/opencode')
    expect(cleared).toEqual(['vm103'])
    expect(await resolve('vm103', 'codex')).toBe('/home/me/.opencode/bin/opencode')
    expect(cleared).toEqual(['vm103'])
  })
})
