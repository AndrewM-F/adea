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
  HARNESS_TYPED_LINE_MAX_BYTES,
  sandboxHarnessLine,
  shellWord,
  typedHarnessLine,
  agentMessageInput,
  typedText,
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

  for (const shell of ['bash', 'zsh', 'fish'])
    test.skipIf(!Bun.which(shell))(`${shell} reads every quoted word back unchanged`, () => {
      const words = [
        'a\\b',
        "it\\'s one word",
        '\\\\',
        'ends with \\',
        "'\\''",
        'two\nlines "$HOME"',
      ]
      for (const word of words) {
        const read = spawnSync(shell, ['-c', `printf '%s.' ${shellWord(word)}`], {
          encoding: 'utf8',
        })
        expect(read.stdout).toBe(`${word}.`)
      }
    })

  test('the host-built environment is assigned ahead of the command', () => {
    expect(harnessCommandLine({ executable: '/opt/bin/pi' })).toBe('/opt/bin/pi')
    expect(
      harnessCommandLine({
        executable: '/opt/bin/codex',
        args: ['-c', 'mcp_servers={}'],
        env: { CODEX_HOME: '/tmp/adea codex' },
      })
    ).toBe(`CODEX_HOME='/tmp/adea codex' /opt/bin/codex -c 'mcp_servers={}'`)
  })

  test('its environment reaches the harness alone, and is never a process argument', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-harness-env-'))
    try {
      const bin = join(dir, 'harness')
      writeFileSync(bin, '#!/bin/sh\nprintf "%s" "$LAUNCH_VALUE"\n')
      chmodSync(bin, 0o755)
      const line = harnessCommandLine({ executable: bin, env: { LAUNCH_VALUE: "it's set" } })
      // The first word is the assignment itself, so no process is started with it as an argument.
      expect(line.startsWith('LAUNCH_VALUE=')).toBe(true)
      const run = spawnSync('sh', ['-c', `${line}; printf "|%s" "\${LAUNCH_VALUE-unset}"`], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      })
      expect(run.stdout).toBe("it's set|unset")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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

  test('a shell that swallows the start mark still ends the run at its next prompt', () => {
    // The finish alone may arrive, with its status.
    const finish = rig()
    finish.watcher.onData(event('A'))
    finish.watcher.onData(event('D', '3'))
    expect(finish.ended).toEqual([3])
    // Or neither mark: the whole next prompt says the command is over, with no status.
    const neither = rig()
    neither.watcher.onData(event('P', '/repo'))
    neither.watcher.onData(event('A'))
    neither.watcher.onData(event('A'))
    expect(neither.ended).toEqual([])
    neither.watcher.onData(event('P', '/repo'))
    expect(neither.ended).toEqual([])
    neither.watcher.onData(event('A'))
    expect(neither.ended).toEqual([null])
    // Typed before the shell ever said it was ready, the first prompt ends nothing.
    const early = rig()
    early.fireTimeout()
    early.watcher.onData(event('P', '/repo'))
    early.watcher.onData(event('A'))
    expect(early.ended).toEqual([])
  })

  test('a shell whose wrapper says nothing still gets the command after the ready timeout', () => {
    const { watcher, written, fireTimeout } = rig()
    fireTimeout()
    expect(written).toEqual(['/opt/bin/claude --model sonnet\r'])
    watcher.onData(event('A'))
    expect(written).toHaveLength(1)
  })

  test('a shell whose wrapper has started waits for its prompt, not the short timeout', () => {
    // Dec 13: a sandbox pane's line was typed 4 s in, while the guest was still starting, and showed
    // over the banner without ever running.
    const waits: number[] = []
    const written: string[] = []
    const watcher = createHarnessShellWatcher({
      key: KEY,
      command: 'claude',
      write: (text) => written.push(text),
      onEnded: () => undefined,
      setTimer: (_callback, ms) => {
        waits.push(ms)
        return () => undefined
      },
      readyTimeoutMs: 60_000,
    })
    expect(waits).toEqual([60_000])
    watcher.onData(event('S', 'bash;adea'))
    expect(waits).toEqual([60_000, 60_000])
    expect(written).toEqual([])
    watcher.onData(event('A'))
    expect(written).toEqual(['claude\r'])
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

// Dec 12 feedback: a new Sandbox session printed "env: '2.1.346': No such file or directory" and
// Claude Code never started. Discovery resolves the host's `claude` through its links, and Claude
// Code's installer links it to `~/.local/share/claude/versions/2.1.346`: the file's name is its
// version. The family names the command in the guest; a bare version is never one.
test('a harness in a sandbox is named by its family, never by a versioned file name', () => {
  const versioned = '/home/me/.local/share/claude/versions/2.1.346'
  expect(guestHarnessCommand(versioned, 'claude-code')).toBe('claude')
  expect(guestHarnessCommand(versioned)).toBeUndefined()
  expect(guestHarnessCommand('/opt/kiro/bin/kiro-cli-2', 'kiro')).toBe('kiro-cli')
  expect(guestHarnessCommand('/usr/local/bin/codex', 'codex')).toBe('codex')
  // A family discovery does not know falls back to the executable's own name.
  expect(guestHarnessCommand('/usr/local/bin/codex', 'unknown-family')).toBe('codex')
})

test('the line typed in a sandbox for Claude Code is exactly its fullscreen switch and command', () => {
  const line = sandboxHarnessLine({
    executable: '/home/me/.local/share/claude/versions/2.1.346',
    family: 'claude-code',
    args: ['--session-id', '6f1c2a40-0000-4000-8000-000000000001'],
    env: { CLAUDE_CODE_NO_FLICKER: '1', CLAUDE_CONFIG_DIR: '/home/me/.adea/claude' },
    guestEnvKeys: GUEST_HARNESS_ENV_KEYS,
  })
  expect(line).toBe(
    'CLAUDE_CODE_NO_FLICKER=1 claude --session-id 6f1c2a40-0000-4000-8000-000000000001'
  )
  // What the guest's shell reads: the assignment, then the command and its flags.
  const words = spawnSync('bash', ['-c', 'printf "%s\\n" ' + line!], { encoding: 'utf8' })
  expect(words.stdout.split('\n').filter(Boolean)).toEqual([
    'CLAUDE_CODE_NO_FLICKER=1',
    'claude',
    '--session-id',
    '6f1c2a40-0000-4000-8000-000000000001',
  ])
  expect(
    sandboxHarnessLine({
      executable: '/home/me/.local/share/claude/versions/2.1.346',
      guestEnvKeys: GUEST_HARNESS_ENV_KEYS,
    })
  ).toBeUndefined()
})

test("a sandbox harness keeps only the fullscreen switches of the host's environment", () => {
  expect(GUEST_HARNESS_ENV_KEYS.has('CLAUDE_CODE_NO_FLICKER')).toBe(true)
  expect(GUEST_HARNESS_ENV_KEYS.has('CLAUDE_CONFIG_DIR')).toBe(false)
  expect(harnessCommandLine({ executable: 'claude', env: { CLAUDE_CODE_NO_FLICKER: '1' } })).toBe(
    'CLAUDE_CODE_NO_FLICKER=1 claude'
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

describe('a harness line too long for one terminal line', () => {
  test('is sourced from a self-removing script; a short line is typed as it is', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-typed-line-'))
    try {
      const path = join(dir, 'launch.sh')
      const written: string[] = []
      const script = { path, write: (content: string) => written.push(content) }
      expect(typedHarnessLine('claude --resume abc', script)).toBe('claude --resume abc')
      expect(written).toEqual([])
      // Codex's inline `-c mcp_servers={…}` has no file form; the whole line moves instead.
      const long = harnessCommandLine({
        executable: '/opt/codex',
        args: ['-c', `mcp_servers={pencil={command="/opt/bun",env={K="${'v'.repeat(1500)}"}}}`],
      })
      const typed = typedHarnessLine(long, {
        path,
        write: (content) => writeFileSync(path, content, { mode: 0o600 }),
      })
      expect(typed).toBe(`. ${path}`)
      expect(encoder.encode(typed).length).toBeLessThan(HARNESS_TYPED_LINE_MAX_BYTES)
      expect(readFileSync(path, 'utf8')).toBe(`rm -f -- ${path}\n${long}\n`)
      // Sourced by a POSIX shell, it runs the line and leaves no file behind.
      const bin = join(dir, 'codex')
      writeFileSync(bin, '#!/bin/sh\nprintf "%s" "$2" | wc -c\n')
      chmodSync(bin, 0o755)
      const sourced = typedHarnessLine(long.replace('/opt/codex', bin), {
        path,
        write: (content) => writeFileSync(path, content, { mode: 0o600 }),
      })
      const run = spawnSync('sh', ['-c', sourced], { encoding: 'utf8' })
      expect(run.stdout.trim()).toBe(String(long.length - "/opt/codex -c ''".length))
      expect(() => readFileSync(path)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a short line with a line break in it (a first prompt) is sourced, and reaches the harness whole', () => {
    // Typed, the break would be Enter at the shell's prompt (adea#399: a handoff to Codex or Pi).
    const dir = mkdtempSync(join(tmpdir(), 'adea-typed-line-'))
    try {
      const path = join(dir, 'launch.sh')
      const bin = join(dir, 'pi')
      writeFileSync(bin, '#!/bin/sh\nprintf "%s" "$1"\n')
      chmodSync(bin, 0o755)
      const prompt = "[ADEA context handoff]\nIt's the 'parser' work.\n\n## New request\nGo on."
      const line = harnessCommandLine({ executable: bin, args: [prompt] })
      expect(encoder.encode(line).length).toBeLessThan(HARNESS_TYPED_LINE_MAX_BYTES)
      const typed = typedHarnessLine(line, {
        path,
        write: (content) => writeFileSync(path, content, { mode: 0o600 }),
      })
      expect(typed).toBe(`. ${path}`)
      const run = spawnSync('sh', ['-c', typed], { encoding: 'utf8' })
      expect(run.stdout).toBe(prompt)
      expect(() => readFileSync(path)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a short line with any other control character in it is sourced, never typed', () => {
    for (const code of [0x01, 0x03, 0x04, 0x09, 0x15, 0x1b, 0x7f, 0x9b]) {
      const written: string[] = []
      const line = harnessCommandLine({
        executable: 'pi',
        args: [`before${String.fromCharCode(code)}after`],
      })
      const script = { path: '/tmp/launch.sh', write: (content: string) => written.push(content) }
      expect(typedHarnessLine(line, script)).toBe('. /tmp/launch.sh')
      expect(written).toEqual([`rm -f -- /tmp/launch.sh\n${line}\n`])
    }
  })

  test('a message for an agent TUI carries no control character but line breaks and tabs', () => {
    const controls = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).join('')
    expect(agentMessageInput('a\x03b\x04c\x7fd\x9be').body).toBe('abcde')
    expect(agentMessageInput('a\tb').body).toBe('\x1b[200~a\tb\x1b[201~')
    expect(typedText(controls)).not.toMatch(/[^\P{Cc}\n\t]/u)
    expect(typedText('one\r\ntwo\rthree\t\u00e9')).toBe('one\ntwo\nthree\t\u00e9')
  })

  test('a message for an agent TUI pastes many lines as one block and submits once (#395)', () => {
    expect(agentMessageInput('fix the name')).toEqual({ body: 'fix the name', submit: '\r' })
    expect(agentMessageInput('a.ts:3 rename\r\nb.ts:9 \x1b[201~again')).toEqual({
      body: '\x1b[200~a.ts:3 rename\nb.ts:9 [201~again\x1b[201~',
      submit: '\r',
    })
  })
})
