// A harness launched into a terminal runs inside the login shell: typed at the shell's first
// prompt, and observed to end when the wrapper's verified events say its command finished.
// Dec 2 feedback: Ctrl+D quits the harness back into the terminal, never ends the terminal.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GUEST_HARNESS_ENV_KEYS } from '../shell/src/dev-runtime/harness/launch-options'
import {
  createHarnessShellWatcher,
  guestHarnessCommand,
  guestHarnessLine,
  harnessCommandLine,
  shellWord,
} from '../shell/src/dev-runtime/terminal/harness-in-shell'

const KEY = '0123456789abcdef'.repeat(2)
const encoder = new TextEncoder()
let counter = 0
/** One wrapper event as the shell prints it: ESC ] 6973 ; key ; counter ; kind ; payload BEL. */
const event = (kind: string, payload = '', key = KEY) =>
  encoder.encode(`\x1b]6973;${key};${++counter};${kind};${payload}\x07`)

function rig(options: { readyTimeoutMs?: number } = {}) {
  const written: string[] = []
  const ended: (number | null)[] = []
  let fire: (() => void) | undefined
  let cancelled = false
  const watcher = createHarnessShellWatcher({
    key: KEY,
    command: '/opt/bin/claude --model sonnet',
    write: (text) => written.push(text),
    onEnded: (code) => ended.push(code),
    setTimer: (callback) => {
      fire = callback
      return () => {
        cancelled = true
      }
    },
    ...options,
  })
  return { watcher, written, ended, fireTimeout: () => fire?.(), cancelled: () => cancelled }
}

describe('harness command line', () => {
  test('plain words stay plain and the rest is single-quoted for zsh, bash and fish', () => {
    expect(shellWord('/opt/bin/claude')).toBe('/opt/bin/claude')
    expect(shellWord('--model=gpt-5')).toBe('--model=gpt-5')
    expect(shellWord('/Applications/My App/bin/pi')).toBe(`'/Applications/My App/bin/pi'`)
    expect(shellWord(`it's`)).toBe(`'it'\\''s'`)
    expect(shellWord('$HOME;rm -rf /')).toBe(`'$HOME;rm -rf /'`)
    expect(shellWord('')).toBe(`''`)
  })

  test('the host-built environment reaches only the harness, through env', () => {
    expect(harnessCommandLine({ executable: '/opt/bin/pi' })).toBe('/opt/bin/pi')
    expect(
      harnessCommandLine({
        executable: '/opt/bin/codex',
        args: ['-c', 'mcp_servers={}'],
        env: { CODEX_HOME: '/tmp/adea codex' },
      })
    ).toBe(`env CODEX_HOME='/tmp/adea codex' /opt/bin/codex -c 'mcp_servers={}'`)
  })
})

describe('harness shell watcher', () => {
  test('types the harness at the first prompt and reports how it finished', () => {
    const { watcher, written, ended, cancelled } = rig()
    // The wrapper starts and draws its prompt: the command is typed once.
    watcher.onData(event('S', 'zsh;adea'))
    expect(written).toEqual([])
    watcher.onData(event('A'))
    expect(written).toEqual(['/opt/bin/claude --model sonnet\r'])
    expect(cancelled()).toBe(true)
    watcher.onData(event('A'))
    expect(written).toHaveLength(1)
    // The harness runs, then quits (Ctrl+D): the shell reports its status and is back.
    watcher.onData(event('C', '/opt/bin/claude --model sonnet'))
    expect(ended).toEqual([])
    watcher.onData(event('D', '0'))
    expect(ended).toEqual([0])
    // Later commands in the same shell are the person's own.
    watcher.onData(event('C', 'ls'))
    watcher.onData(event('D', '1'))
    expect(ended).toEqual([0])
  })

  test('a shell whose wrapper says nothing still gets the command after the ready timeout', () => {
    const { watcher, written, fireTimeout } = rig()
    fireTimeout()
    expect(written).toEqual(['/opt/bin/claude --model sonnet\r'])
    watcher.onData(event('A'))
    expect(written).toHaveLength(1)
  })

  test('an event printed with another key is output, never a prompt or an exit', () => {
    const { watcher, written, ended } = rig()
    watcher.onData(event('A', '', 'f'.repeat(32)))
    expect(written).toEqual([])
    watcher.onData(event('A'))
    watcher.onData(event('C', 'claude'))
    watcher.onData(event('D', '0', 'f'.repeat(32)))
    expect(ended).toEqual([])
    // A status the wrapper did not give as a number is reported as unknown.
    watcher.onData(event('D', 'x'))
    expect(ended).toEqual([null])
  })

  // Mac check of !885: with no pane attached the host's viewer is the only one seeing the harness
  // start, so the events go to the host's shell state for a pane that attaches later.
  test('every verified event reaches the host in stream order, a forged one never', () => {
    const seen: string[] = []
    const watcher = createHarnessShellWatcher({
      key: KEY,
      command: 'claude',
      write: () => undefined,
      onEnded: () => undefined,
      onEvent: (verified) => seen.push(`${verified.kind}:${verified.payload}`),
      setTimer: () => () => undefined,
    })
    watcher.onData(event('S', 'zsh;adea'))
    watcher.onData(event('A'))
    watcher.onData(event('C', 'forged', 'f'.repeat(32)))
    watcher.onData(event('C', 'claude'))
    watcher.onData(event('D', '0'))
    expect(seen).toEqual(['S:zsh;adea', 'A:', 'C:claude', 'D:0'])
  })

  test('a disposed watcher types nothing and reports nothing', () => {
    const { watcher, written, ended, fireTimeout } = rig()
    watcher.dispose()
    fireTimeout()
    watcher.onData(event('A'))
    watcher.onData(event('C', 'claude'))
    watcher.onData(event('D', '0'))
    expect(written).toEqual([])
    expect(ended).toEqual([])
  })
})

// A Sandbox session's harness runs the sandbox's own install, named by command, never the host's
// executable path.
test('a harness runs in a sandbox by its command name, or not at all', () => {
  expect(guestHarnessCommand('/home/me/.local/bin/claude')).toBe('claude')
  expect(guestHarnessCommand('C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd')).toBe('codex')
  expect(guestHarnessCommand('/usr/local/bin/pi')).toBe('pi')
  expect(guestHarnessCommand('/opt/bin/rm -rf')).toBeUndefined()
  expect(guestHarnessCommand('/opt/bin/')).toBeUndefined()
})

test("a sandbox harness keeps only the fullscreen switches of the host's environment", () => {
  expect(GUEST_HARNESS_ENV_KEYS.has('CLAUDE_CODE_NO_FLICKER')).toBe(true)
  expect(GUEST_HARNESS_ENV_KEYS.has('CLAUDE_CONFIG_DIR')).toBe(false)
  expect(harnessCommandLine({ executable: 'claude', env: { CLAUDE_CODE_NO_FLICKER: '1' } })).toBe(
    'env CLAUDE_CODE_NO_FLICKER=1 claude'
  )
})

// Dec 11 feedback: a Pi session in a sandbox said "pi: command not found". No Pi kit can share a
// sandbox with Claude Code, so the guest fetches Pi's standalone release the first time.
test('pi is fetched into a sandbox that lacks it, once; other harnesses are typed as they are', () => {
  expect(guestHarnessLine('claude', 'claude --resume x')).toBe('claude --resume x')
  const home = mkdtempSync(join(tmpdir(), 'adea-guest-pi-'))
  try {
    const bin = join(home, 'bin')
    mkdirSync(bin)
    // The test is about a guest lacking Pi, even when the test host already has it.
    for (const tool of ['bash', 'gzip', 'mkdir', 'mktemp', 'mv', 'rm', 'sed', 'tar']) {
      const executable = Bun.which(tool)
      if (!executable) throw new Error(`${tool} is required by the Pi fixture`)
      symlinkSync(executable, join(bin, tool))
    }
    const log = join(home, 'curl.log')
    // curl hands over an archive holding pi/pi, as the release does.
    const archive = join(home, 'release')
    mkdirSync(join(archive, 'pi'), { recursive: true })
    writeFileSync(join(archive, 'pi', 'pi'), '#!/bin/sh\necho "pi ran $*"\n')
    chmodSync(join(archive, 'pi', 'pi'), 0o755)
    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh\necho "$@" >> '${log}'\ntar -cz -C '${archive}' pi\n`
    )
    writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho x86_64\n')
    chmodSync(join(bin, 'curl'), 0o755)
    chmodSync(join(bin, 'uname'), 0o755)
    const line = guestHarnessLine(
      'pi',
      harnessCommandLine({ executable: 'pi', args: ['--session', 'a b'] })
    )
    const run = () =>
      spawnSync('bash', ['--norc', '--noprofile', '-c', line], {
        env: { HOME: home, PATH: bin },
        encoding: 'utf8',
      })
    const first = run()
    expect(first).toMatchObject({ status: 0, stderr: '' })
    expect(first.stdout.trim()).toBe('pi ran --session a b')
    expect(readFileSync(log, 'utf8')).toContain('pi-linux-x64.tar.gz')
    expect(run().stdout.trim()).toBe('pi ran --session a b')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
