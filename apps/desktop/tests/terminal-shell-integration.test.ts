// The authenticated shell wrapper (Adea terminal): login-shell
// detection, the stream filter that turns verified wrapper events into the
// renderer's 6974 sequences, and real zsh/bash/fish sessions that load the
// person's own startup files unchanged and report command boundaries.
import { afterAll, describe, expect, test } from 'bun:test'
import { createOutputCredit } from '../shell/src/dev-runtime/terminal/register'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createShellEventFilter,
  createShellIntegration,
  encodeShellState,
  initialShellState,
  FOREGROUND_STATE_KEY,
  rememberShellState,
  encodeVerifiedEvent,
  encodeWindowTitle,
  isShellStateEvent,
  worktreeRelativeCwd,
  wrapperFiles,
} from '../shell/src/dev-runtime/terminal/shell-integration'
import { completePath } from '../shell/src/dev-runtime/terminal/path-completion'
import { readGitBranch, type GitHeadDeps } from '../shell/src/dev-runtime/terminal/git-head'
import {
  detectShells,
  loginShellPath,
  profileIdForShell,
  shellKindOf,
  type ShellDetectionDeps,
} from '../shell/src/dev-runtime/terminal/shells'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'adea-shell-int-'))
  roots.push(root)
  return root
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (text: string) => encoder.encode(text)
const text = (value: Uint8Array) => decoder.decode(value)

function deps(overrides: Partial<ShellDetectionDeps> = {}): ShellDetectionDeps {
  const executables = new Set([
    '/bin/zsh',
    '/bin/bash',
    '/opt/homebrew/bin/fish',
    '/opt/homebrew/bin/bash',
  ])
  return {
    accountShell: () => '/opt/homebrew/bin/fish',
    env: { SHELL: '/bin/zsh' },
    readEtcShells: () => '# comment\n/bin/bash\n/bin/sh\n/bin/zsh\n/opt/homebrew/bin/fish\n',
    isExecutable: (path) => executables.has(path) || path === '/bin/sh',
    realpath: (path) => path,
    ...overrides,
  }
}

describe('shell detection', () => {
  test('the account record names the login shell before $SHELL', () => {
    expect(loginShellPath(deps())).toBe('/opt/homebrew/bin/fish')
    expect(loginShellPath(deps({ accountShell: () => undefined }))).toBe('/bin/zsh')
    expect(loginShellPath(deps({ accountShell: () => 'relative/zsh' }))).toBe('/bin/zsh')
    expect(loginShellPath(deps({ accountShell: () => undefined, env: {} }))).toBeUndefined()
  })

  test('lists the login shell first, skips sh stand-ins and names duplicates by place', () => {
    const shells = detectShells(deps())
    expect(shells[0]).toMatchObject({ path: '/opt/homebrew/bin/fish', kind: 'fish', login: true })
    expect(shells.filter((shell) => shell.login)).toHaveLength(1)
    expect(shells.map((shell) => shell.path)).not.toContain('/bin/sh')
    const bashLabels = shells.filter((shell) => shell.kind === 'bash').map((shell) => shell.label)
    expect(bashLabels).toEqual(['bash (/bin)', 'bash (/opt/homebrew/bin)'])
  })

  test('two paths to one file appear once', () => {
    const shells = detectShells(
      deps({ realpath: (path) => (path === '/opt/homebrew/bin/bash' ? '/bin/bash' : path) })
    )
    expect(shells.filter((shell) => shell.kind === 'bash')).toHaveLength(1)
  })

  test('profile ids are stable UUIDs and keep the ids saved preferences already use', () => {
    expect(profileIdForShell('/bin/zsh')).toBe('00000000-0000-4000-8000-00000000d001')
    const id = profileIdForShell('/opt/homebrew/bin/fish')
    expect(id).toBe(profileIdForShell('/opt/homebrew/bin/fish'))
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(shellKindOf('/usr/bin/pwsh-preview')).toBe('pwsh')
    expect(shellKindOf('/opt/homebrew/bin/nu')).toBe('nu')
  })
})

describe('shell event filter', () => {
  const key = 'k'.repeat(32)
  const event = (counter: number, kind: string, payload: string, end = '\x07') =>
    `\x1b]6973;${key};${counter};${kind};${payload}${end}`

  test('verified events become 6974 in place and other bytes pass unchanged', () => {
    const seen: string[] = []
    const filter = createShellEventFilter(key, (verified) =>
      seen.push(`${verified.kind}:${verified.payload}`)
    )
    const out = text(filter.filter(bytes(`before${event(1, 'C', 'ls -la; echo hi')}after\x1b[0m`)))
    expect(out).toBe('before\x1b]6974;C;ls -la; echo hi\x07after\x1b[0m')
    expect(seen).toEqual(['C:ls -la; echo hi'])
  })

  test('a chunk whose escapes all start something other than a control string passes untouched', () => {
    // Coloured output and TUI repaints spend their escapes on CSI (ESC [). Rebuilding
    // such a chunk byte by byte changed nothing, and the filter now returns it as given.
    const filter = createShellEventFilter(key)
    const coloured = bytes('\x1b[32mok\x1b[0m \x1b[1mbold\x1b[0m\n')
    expect(filter.filter(coloured)).toBe(coloured)
    expect(filter.pending()).toBe(0)
    // The boundary still belongs to the state machine: a chunk ending on ESC may open a
    // sequence in the next one, so it is held rather than passed through.
    const split = createShellEventFilter(key)
    expect(text(split.filter(bytes('a\x1b')))).toBe('a')
    expect(split.pending()).toBe(1)
    expect(text(split.filter(bytes(`]6973;${key};1;C;ls\x07b`)))).toBe('\x1b]6974;C;ls\x07b')
    expect(split.pending()).toBe(0)
  })

  test('each verified P is followed by a host W event relative to the worktree root', () => {
    const filter = createShellEventFilter(key, undefined, '/repo')
    expect(text(filter.filter(bytes(event(1, 'P', '/repo/src/app'))))).toBe(
      '\x1b]6974;P;/repo/src/app\x07\x1b]6974;W;src/app\x07'
    )
    expect(text(filter.filter(bytes(event(2, 'P', '/repo'))))).toBe(
      '\x1b]6974;P;/repo\x07\x1b]6974;W;.\x07'
    )
    expect(text(filter.filter(bytes(event(3, 'P', '/elsewhere'))))).toBe(
      '\x1b]6974;P;/elsewhere\x07\x1b]6974;W;\x07'
    )
    // A shell can never send W itself.
    expect(text(filter.filter(bytes(event(4, 'W', 'src'))))).toBe('')
    // Without a root nothing is added.
    const plain = createShellEventFilter(key)
    expect(text(plain.filter(bytes(event(1, 'P', '/repo/src'))))).toBe('\x1b]6974;P;/repo/src\x07')
  })

  test('credit follows the source through expanding, split and dropped shell events', () => {
    const filter = createShellEventFilter(key, undefined, '/repo')
    const credits = createOutputCredit()
    const cwd = '/repo/' + 'directory/'.repeat(10) + 'src'
    const first = bytes(event(1, 'P', cwd, '\x1b'))
    const next = bytes(event(2, 'P', cwd))
    const dropped = bytes('\x1b]6974;P;ignored\x07')
    const split = filter.filterWithSource(first)
    expect(split.bytes).toHaveLength(0)
    expect(split.sourceBytes).toBe(0)
    // The ESC in the split ST terminator is still an uncredited source byte.
    expect(filter.pending()).toBe(first.length)
    const completed = filter.filterWithSource(bytes('\\'))
    expect(completed.sourceBytes).toBe(first.length + 1)
    expect(completed.bytes.length).toBeGreaterThan(completed.sourceBytes)
    expect(filter.pending()).toBe(0)

    // A discarded 6974 shares a wire chunk with a valid event. Its credit is
    // counted separately, not mistaken for part of the expanded output.
    const mixed = new Uint8Array([...dropped, ...next])
    const forwarded = filter.filterWithSource(mixed)
    expect(forwarded.bytes.length).toBeGreaterThan(next.length)
    expect(forwarded.sourceBytes).toBe(next.length)
    expect(mixed.length - forwarded.sourceBytes - filter.pending()).toBe(dropped.length)

    // Attach-time status contributes renderer bytes but consumes no Core credit.
    credits.append(9, 0)
    credits.append(completed.bytes.length, completed.sourceBytes)
    credits.append(forwarded.bytes.length, forwarded.sourceBytes)
    expect(credits.acknowledge(9 + completed.bytes.length - 1)).toBe(0)
    expect(credits.acknowledge(1 + forwarded.bytes.length)).toBe(first.length + 1 + next.length)
    expect(credits.acknowledge(forwarded.bytes.length)).toBe(0)
  })

  test('a new viewer gets the shell state first, in a fixed order, with its worktree folder', () => {
    const latest = new Map([
      ['G', 'main'],
      ['P', '/repo/src'],
      ['S', 'zsh;adea'],
    ])
    expect(text(encodeShellState(latest, '/repo'))).toBe(
      '\x1b]6974;S;zsh;adea\x07\x1b]6974;P;/repo/src\x07\x1b]6974;W;src\x07\x1b]6974;G;main\x07'
    )
    expect(text(encodeShellState(new Map()))).toBe('')
    expect(['S', 'P', 'G', 'N', 'A', 'C', 'D'].every(isShellStateEvent)).toBe(true)
    expect(isShellStateEvent('W')).toBe(false)
  })

  // Mac check of !885: a pane attaching while a harness ran showed its "Run a command" input,
  // since the command's start was gone with the screen Core repaints. It is replayed now.
  test('a command still running is replayed to a new viewer as its prompt and start', () => {
    const latest = new Map([['S', 'zsh;adea']])
    rememberShellState(latest, { kind: 'A', payload: '' })
    rememberShellState(latest, {
      kind: 'C',
      payload: '/Users/me/.local/share/claude/versions/2.1.334',
    })
    expect(text(encodeShellState(latest))).toBe(
      '\x1b]6974;S;zsh;adea\x07\x1b]6974;A;\x07' +
        '\x1b]6974;C;/Users/me/.local/share/claude/versions/2.1.334\x07'
    )
    // It finished (D), or the next prompt drew (A): nothing runs. After A, the prompt is ready
    // so a viewer attaching now (a split sandbox pane, or a reattach) does not wait for A again.
    rememberShellState(latest, { kind: 'D', payload: '0' })
    expect(text(encodeShellState(latest))).toBe('\x1b]6974;S;zsh;adea\x07')
    rememberShellState(latest, { kind: 'C', payload: 'bun run dev' })
    rememberShellState(latest, { kind: 'A', payload: '' })
    expect(latest.has('C')).toBe(false)
    expect(text(encodeShellState(latest))).toBe('\x1b]6974;S;zsh;adea\x07\x1b]6974;A;\x07')
  })

  test('a new terminal is seeded with its shell, folder and branch before its shell reports', () => {
    // A pane that attaches after the shell's first prompt still gets these, so its folder and
    // branch chips and its blocks show before the first command.
    const seeded = initialShellState({
      shell: 'zsh',
      promptMode: 'adea',
      cwd: '/repo',
      branch: 'main',
    })
    expect(text(encodeShellState(seeded, '/repo'))).toBe(
      '\x1b]6974;S;zsh;adea\x07\x1b]6974;P;/repo\x07\x1b]6974;W;.\x07\x1b]6974;G;main\x07'
    )
    // The shell's own reports replace the seed.
    rememberShellState(seeded, { kind: 'P', payload: '/repo/src' })
    expect(seeded.get('P')).toBe('/repo/src')
    const outside = initialShellState({ shell: 'bash', promptMode: 'shell', cwd: '/tmp' })
    expect([...outside.entries()]).toEqual([
      ['S', 'bash;shell'],
      ['P', '/tmp'],
    ])
    // A shell found again after a relaunch, in a folder that is no repository, says so: the pane
    // shows no branch there, not the worktree's.
    const noRepo = initialShellState({
      shell: 'bash',
      promptMode: 'adea',
      cwd: '/tmp',
      branch: '',
    })
    expect(text(encodeShellState(noRepo))).toContain('\x1b]6974;G;\x07')
    const recovered = initialShellState({
      shell: 'bash',
      promptMode: 'adea',
      cwd: '/workspace',
      promptReady: true,
    })
    expect(text(encodeShellState(recovered))).toBe(
      '\x1b]6974;S;bash;adea\x07\x1b]6974;P;/workspace\x07\x1b]6974;A;\x07'
    )
  })

  test('the process in front of the shell is sent after the command it runs, as F', () => {
    // Core names what an alias or script really runs (`lg` is lazygit); a pane attaching while it
    // runs is told it after the command, so its tab and title show that app at once.
    const seeded = initialShellState({
      shell: 'zsh',
      promptMode: 'adea',
      cwd: '/repo',
      command: 'lazygit',
      foreground: 'lazygit',
    })
    expect(seeded.get(FOREGROUND_STATE_KEY)).toBe('lazygit')
    expect(text(encodeShellState(seeded))).toBe(
      '\x1b]6974;S;zsh;adea\x07\x1b]6974;P;/repo\x07' +
        '\x1b]6974;A;\x07\x1b]6974;C;lazygit\x07\x1b]6974;F;lazygit\x07'
    )
    expect(text(encodeVerifiedEvent({ kind: 'F', payload: '' }))).toBe('\x1b]6974;F;\x07')
  })

  test('a reattached pane is told the window title its program set, without control bytes', () => {
    expect(text(encodeWindowTitle('main.ts - NVIM'))).toBe('\x1b]2;main.ts - NVIM\x07')
    // An escape or bell inside the title cannot end the sequence early or start another.
    expect(text(encodeWindowTitle('a\x07b\x1b]52;c;x'))).toBe('\x1b]2;a b ]52;c;x\x07')
    expect(encodeWindowTitle('').byteLength).toBe(0)
    expect(encodeWindowTitle(' \x1b ').byteLength).toBe(0)
    expect(encodeWindowTitle(undefined).byteLength).toBe(0)
    expect(text(encodeWindowTitle('x'.repeat(400)))).toBe(`\x1b]2;${'x'.repeat(256)}\x07`)
  })

  test('the seeded branch is read from HEAD, through a linked worktree, or a detached hash', () => {
    const files = new Map<string, string>([
      ['/repo/.git/HEAD', 'ref: refs/heads/feature/x\n'],
      ['/wt/.git', 'gitdir: ../repo/.git/worktrees/wt\n'],
      ['/repo/.git/worktrees/wt/HEAD', 'ref: refs/heads/session-1\n'],
      ['/detached/.git/HEAD', `${'a1b2c3d4e5'.repeat(4)}\n`],
    ])
    const dirs = new Set(['/repo/.git', '/detached/.git'])
    const repos: GitHeadDeps = {
      readText: (path) => files.get(path),
      kind: (path) => (dirs.has(path) ? 'dir' : files.has(path) ? 'file' : undefined),
    }
    expect(readGitBranch('/repo/src/deep', repos)).toBe('feature/x')
    expect(readGitBranch('/wt', repos)).toBe('session-1')
    expect(readGitBranch('/detached', repos)).toBe('a1b2c3d')
    expect(readGitBranch('/elsewhere', repos)).toBeUndefined()
  })

  test('prompt context is kept per field and replayed after the other state', () => {
    const latest = new Map<string, string>()
    rememberShellState(latest, { kind: 'G', payload: 'main' })
    rememberShellState(latest, { kind: 'X', payload: 'conda=base' })
    rememberShellState(latest, { kind: 'X', payload: 'k8s=dev=east' })
    rememberShellState(latest, { kind: 'X', payload: 'venv=app' })
    // An empty value clears the field; a payload without a field name is ignored.
    rememberShellState(latest, { kind: 'X', payload: 'venv=' })
    rememberShellState(latest, { kind: 'X', payload: '=x' })
    expect([...latest.keys()]).toEqual(['G', 'X:conda', 'X:k8s'])
    expect(text(encodeShellState(latest))).toBe(
      '\x1b]6974;G;main\x07\x1b]6974;X;conda=base\x07\x1b]6974;X;k8s=dev=east\x07'
    )
    expect(isShellStateEvent('X')).toBe(true)
  })

  test('worktree-relative folders never leave the root', () => {
    expect(worktreeRelativeCwd('/repo', '/repo/')).toBe('.')
    expect(worktreeRelativeCwd('/repo/a/b/', '/repo')).toBe('a/b')
    expect(worktreeRelativeCwd('/repository', '/repo')).toBe('')
    expect(worktreeRelativeCwd('/repo/../etc', '/repo')).toBe('')
    expect(worktreeRelativeCwd('/repo//x', '/repo')).toBe('')
  })

  test('a wrong key, a replayed counter or an unknown kind is dropped', () => {
    const filter = createShellEventFilter(key)
    expect(text(filter.filter(bytes(event(5, 'A', ''))))).toBe('\x1b]6974;A;\x07')
    expect(text(filter.filter(bytes(event(5, 'A', ''))))).toBe('')
    expect(text(filter.filter(bytes(event(4, 'A', ''))))).toBe('')
    expect(text(filter.filter(bytes(`\x1b]6973;${'x'.repeat(32)};9;A;\x07`)))).toBe('')
    expect(text(filter.filter(bytes(event(10, 'Z', ''))))).toBe('')
  })

  test('a program can never forge the renderer sequence', () => {
    const filter = createShellEventFilter(key)
    expect(text(filter.filter(bytes('x\x1b]6974;D;0\x07y\x1b]6974;C;rm -rf /\x1b\\z')))).toBe('xyz')
    const keyless = createShellEventFilter(null)
    expect(text(keyless.filter(bytes(event(1, 'C', 'ls'))))).toBe('')
  })

  test('sequences split across chunks, ST terminators and other OSCs', () => {
    const filter = createShellEventFilter(key)
    const whole = `a\x1b]0;title\x07b${event(1, 'D', '127', '\x1b\\')}c\x1b]697;x\x07d`
    let out = ''
    for (const char of whole) out += text(filter.filter(bytes(char)))
    expect(out).toBe('a\x1b]0;title\x07b\x1b]6974;D;127\x07c\x1b]697;x\x07d')
    expect(filter.pending()).toBe(0)
  })

  test('control characters in payloads are neutralised and oversize sequences dropped', () => {
    expect(text(encodeVerifiedEvent({ kind: 'C', payload: 'a\x1b]52;c;x\x07b' }))).toBe(
      '\x1b]6974;C;a ]52;c;x b\x07'
    )
    const filter = createShellEventFilter(key)
    const big = event(1, 'C', 'x'.repeat(10_000))
    expect(text(filter.filter(bytes(`${big}ok`)))).toBe('ok')
  })

  test('an ESC inside a sequence cancels it and starts a new one', () => {
    const filter = createShellEventFilter(key)
    expect(text(filter.filter(bytes(`\x1b]6973;${key};1\x1b[1mbold`)))).toBe('\x1b[1mbold')
  })
})

describe('path completion', () => {
  test('completes from the cwd, an absolute path and home; folders first and ending in /', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'src', 'deep'), { recursive: true })
    writeFileSync(join(root, 'src', 'main.ts'), '')
    writeFileSync(join(root, 'setup.sh'), '')
    writeFileSync(join(root, '.secret'), '')
    const listing = {
      home: root,
      readdir: (path: string) => require('node:fs').readdirSync(path, { withFileTypes: true }),
      isDirectory: () => false,
    }
    expect(completePath({ cwd: root, prefix: 's' }, listing)).toEqual([
      { value: 'src/', directory: true },
      { value: 'setup.sh', directory: false },
    ])
    expect(completePath({ cwd: '/', prefix: 'src/' }, listing)).toEqual([])
    expect(completePath({ cwd: root, prefix: 'src/' }, listing).map((item) => item.value)).toEqual([
      'src/deep/',
      'src/main.ts',
    ])
    expect(completePath({ cwd: '/tmp', prefix: `${root}/se` }, listing)).toEqual([
      { value: `${root}/setup.sh`, directory: false },
    ])
    expect(completePath({ cwd: '/tmp', prefix: '~/src/m' }, listing)).toEqual([
      { value: '~/src/main.ts', directory: false },
    ])
    // Hidden entries only when the typed name starts with a dot.
    expect(
      completePath({ cwd: root, prefix: '' }, listing).map((item) => item.value)
    ).not.toContain('.secret')
    expect(completePath({ cwd: root, prefix: '.' }, listing).map((item) => item.value)).toEqual([
      '.secret',
    ])
    expect(completePath({ cwd: 'relative', prefix: 's' }, listing)).toEqual([])
    expect(completePath({ cwd: root, prefix: 'nope/x' }, listing)).toEqual([])
  })
})

describe('wrapper install', () => {
  test('files are owner-only, content addressed and reused', () => {
    const root = tempRoot()
    const integration = createShellIntegration(root)
    const base = join(root, 'shell-integration')
    const versions = readdir(base).filter((name) => /^[0-9a-f]{16}$/.test(name))
    expect(versions).toHaveLength(1)
    for (const [path] of wrapperFiles()) {
      const stat = statSync(join(base, versions[0]!, path))
      expect(stat.mode & 0o777).toBe(0o600)
    }
    expect(statSync(join(base, 'secret')).mode & 0o777).toBe(0o600)
    const again = createShellIntegration(root)
    expect(again.keyFor('t1')).toBe(integration.keyFor('t1'))
    expect(integration.keyFor('t1')).not.toBe(integration.keyFor('t2'))
  })

  // After an app restart nothing else says which view a terminal's shell was started in.
  test('the prompt mode of a terminal is known to the next app process', () => {
    const root = tempRoot()
    const before = createShellIntegration(root)
    const shell = { shellPath: '/bin/zsh', kind: 'zsh' } as const
    before.launch({ ...shell, terminalId: 'a1', promptMode: 'adea' })
    before.launch({ ...shell, terminalId: 'b2', promptMode: 'shell' })
    before.guestBash!({ terminalId: 'c3', promptMode: 'shell' })
    const keys = join(root, 'shell-integration', 'keys')
    for (const name of readdir(keys)) utimesSync(join(keys, name), 0, 0)
    const after = createShellIntegration(root)
    after.prune!(new Set(['a1', 'b2', 'c3']))
    expect(['a1', 'b2', 'c3'].map((id) => after.promptMode!(id))).toEqual([
      'adea',
      'shell',
      'shell',
    ])
    after.forget('b2')
    expect(readdir(keys).toSorted()).toEqual(['a1', 'c3', 'c3.shell'])
  })

  test('shells without a wrapper get no launch', () => {
    const integration = createShellIntegration(tempRoot())
    expect(
      integration.launch({
        terminalId: 'a',
        shellPath: '/opt/homebrew/bin/nu',
        kind: 'nu',
        promptMode: 'adea',
      })
    ).toBeNull()
  })
})

function readdir(path: string): string[] {
  return require('node:fs').readdirSync(path) as string[]
}

// ── Real shells ───────────────────────────────────────────────────────────────

type Session = {
  root: string
  output: string
  events: Array<{ kind: string; payload: string }>
}

/** Runs one shell under a PTY, types each line once the shell is idle, and filters what it printed. */
async function runShell(
  kind: 'zsh' | 'bash' | 'fish',
  path: string,
  home: string,
  lines: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {}
): Promise<Session> {
  // The data folder on macOS holds a space ("Application Support").
  const root = join(tempRoot(), 'Application Support')
  const integration = createShellIntegration(root)
  const terminalId = '11111111-2222-4333-8444-555555555555'
  const launch = integration.launch({
    terminalId,
    shellPath: path,
    kind,
    promptMode: 'adea',
    env: { HOME: home },
  })!
  const env: Record<string, string> = {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    ...extraEnv,
    ...launch.env,
  }
  const filter = createShellEventFilter(integration.keyFor(terminalId))
  let output = ''
  let prompts = 0
  const proc = Bun.spawn(launch.argv, {
    cwd: home,
    env,
    terminal: {
      cols: 120,
      rows: 40,
      data(_terminal, data) {
        const chunk = text(filter.filter(new Uint8Array(data)))
        prompts += chunk.split('\x1b]6974;A;').length - 1
        output += chunk
      },
    },
  })
  const waitForPrompt = async (count: number) => {
    const deadline = Date.now() + 10_000
    // `prompts` moves in the PTY data callback while this loop waits.
    // oxlint-disable-next-line no-unmodified-loop-condition
    while (prompts < count && Date.now() < deadline) await Bun.sleep(20)
  }
  for (const [index, line] of lines.entries()) {
    await waitForPrompt(index + 1)
    proc.terminal!.write(`${line}\r`)
  }
  await Promise.race([proc.exited, Bun.sleep(10_000)])
  proc.kill()
  // oxlint-disable-next-line no-control-regex
  const events = [...output.matchAll(/\x1b\]6974;([A-Z]);([^\x07]*)\x07/g)].map((match) => ({
    kind: match[1]!,
    payload: match[2]!,
  }))
  return { root, output, events }
}

/** The first line one command printed, without the title and colours fish sets around it. */
function printedBy(session: Session, command: string): string | undefined {
  // oxlint-disable-next-line no-control-regex
  const decoration = /\x1b(?:\][^\x07]*\x07|\[[0-9;?]*[A-Za-z]|\([A-Z])/g
  const after = session.output.split(`\x1b]6974;C;${command}\x07`)[1]
  return after?.replace(decoration, '').split('\r\n')[0]?.trim()
}

function which(name: string): string | undefined {
  for (const dir of ['/bin', '/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'])
    if (existsSync(join(dir, name))) return join(dir, name)
  return undefined
}

const shells = (['zsh', 'bash', 'fish'] as const).flatMap((kind) => {
  const path = which(kind)
  return path ? [[kind, path] as const] : []
})

describe.each(shells)('%s wrapper', (kind, path) => {
  test('loads the person’s own files, reports commands, exits and cwd, and leaves no key behind', async () => {
    const home = tempRoot()
    const marker = 'adea-own-rc-loaded'
    if (kind === 'zsh') {
      writeFileSync(join(home, '.zshrc'), `export OWN_RC=${marker}\nPS1='own> '\n`)
      writeFileSync(join(home, '.zshenv'), 'export OWN_ENV=1\n')
    } else if (kind === 'bash') {
      writeFileSync(join(home, '.bash_profile'), `export OWN_RC=${marker}\nPS1='own> '\n`)
    } else {
      mkdirSync(join(home, '.config', 'fish'), { recursive: true })
      writeFileSync(join(home, '.config', 'fish', 'config.fish'), `set -gx OWN_RC ${marker}\n`)
      // Already there, so fish does not start writing its completions on first use.
      mkdirSync(join(home, '.local', 'share', 'fish', 'generated_completions'), { recursive: true })
    }
    const before = snapshot(home)
    const session = await runShell(kind, path, home, [
      'echo "rc=$OWN_RC"',
      'env | grep -c ADEA_ || true',
      'false',
      'cd /tmp',
      'exit',
    ])
    expect(session.output).toContain(`rc=${marker}`)
    // No ADEA_ variable (and so no key file path) reaches the programs the shell runs.
    expect(printedBy(session, 'env | grep -c ADEA_ || true')).toBe('0')
    expect(session.output).not.toContain('6973')
    const kinds = session.events.map((event) => event.kind)
    expect(kinds[0]).toBe('S')
    // The Node.js version on PATH is reported once (empty when there is none), not every prompt.
    expect(kinds.filter((eventKind) => eventKind === 'N')).toHaveLength(1)
    expect(session.events[0]!.payload).toBe(`${kind};adea`)
    const commands = session.events
      .filter((event) => event.kind === 'C')
      .map((event) => event.payload)
    expect(commands).toEqual([
      'echo "rc=$OWN_RC"',
      'env | grep -c ADEA_ || true',
      'false',
      'cd /tmp',
      'exit',
    ])
    const exits = session.events.filter((event) => event.kind === 'D').map((event) => event.payload)
    expect(exits.slice(0, 3)).toEqual(['0', '0', '1'])
    const cwds = session.events.filter((event) => event.kind === 'P').map((event) => event.payload)
    expect(cwds.at(-1)).toMatch(/\/tmp$/)
    // The wrapper never touched the person's files.
    expect(snapshot(home)).toEqual(before)
  })
})

// A sandbox pane's login banner (Docker's whale) is drawn with autowrap off, then on again.
test('bash draws the login files with autowrap off when asked, and only then', async () => {
  const bash = shells.find(([kind]) => kind === 'bash')
  if (!bash) return
  const home = tempRoot()
  writeFileSync(join(home, '.bash_profile'), "printf 'BANNER\\n'\n")
  const cut = await runShell('bash', bash[1], home, ['exit'], { ADEA_SHELL_BANNER_NOWRAP: '1' })
  expect(cut.output).toContain('\x1b[?7lBANNER')
  expect(cut.output.replace('\r\n', '\n')).toContain('BANNER\n\x1b[?7h')
  const plain = await runShell('bash', bash[1], home, ['exit'])
  expect(plain.output).not.toContain('\x1b[?7l')
})

// Dec 12 feedback: `ls` in a sandbox pane was plain white. The guest's image sets up no colour
// for ls and grep; the wrapper does, when a sandbox pane asks, and never over the person's own.
test('bash colours ls and grep when asked, keeping the aliases the person set', async () => {
  const bash = shells.find(([kind]) => kind === 'bash')
  if (!bash) return
  const home = tempRoot()
  const colours = await runShell('bash', bash[1], home, ['alias ls grep', 'exit'], {
    ADEA_SHELL_COLORS: '1',
  })
  expect(colours.output).toContain("alias ls='ls --color=auto'")
  expect(colours.output).toContain("alias grep='grep --color=auto'")
  const plain = await runShell('bash', bash[1], tempRoot(), ['alias ls', 'exit'])
  expect(plain.output).not.toContain("alias ls='ls --color=auto'")
  const own = tempRoot()
  writeFileSync(join(own, '.bash_profile'), "alias ls='ls -F'\n")
  const kept = await runShell('bash', bash[1], own, ['alias ls', 'exit'], {
    ADEA_SHELL_COLORS: '1',
  })
  expect(kept.output).toContain("alias ls='ls -F'")
  expect(kept.output).not.toContain("alias ls='ls --color=auto'")
})

describe.each(shells)('%s wrapper prompt context', (kind, path) => {
  test('reports environments, cluster, git status and other version control as X events', async () => {
    const home = tempRoot()
    const repo = join(home, 'repo')
    mkdirSync(repo)
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-C', repo, ...args], {
        env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      })
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=a@b.c', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-m', 'one')
    writeFileSync(join(repo, 'new.txt'), 'x\n')
    mkdirSync(join(home, 'hg', '.hg'), { recursive: true })
    writeFileSync(join(home, 'hg', '.hg', 'branch'), 'feature\n')
    mkdirSync(join(home, '.kube'))
    writeFileSync(join(home, '.kube', 'config'), 'apiVersion: v1\ncurrent-context: dev-cluster\n')
    const session = await runShell(kind, path, home, ['cd repo', 'cd ../hg', 'exit'], {
      CONDA_DEFAULT_ENV: 'base',
      VIRTUAL_ENV: join(home, 'proj', '.venv'),
      USER: 'tester',
    })
    const context = new Map<string, string[]>()
    for (const event of session.events.filter((entry) => entry.kind === 'X')) {
      const separator = event.payload.indexOf('=')
      const field = event.payload.slice(0, separator)
      context.set(field, [...(context.get(field) ?? []), event.payload.slice(separator + 1)])
    }
    expect(context.get('conda')).toEqual(['base'])
    expect(context.get('venv')).toEqual(['.venv'])
    // fish sets $USER from the account itself.
    if (kind === 'fish') expect(context.get('user')).toHaveLength(1)
    else expect(context.get('user')).toEqual(['tester'])
    expect(context.get('k8s')).toEqual(['dev-cluster'])
    // In the repo: no upstream, one untracked file. Then the Mercurial folder.
    expect(context.get('gitstatus')).toContain(' 1')
    expect(context.get('vcs')).toContain('hg:feature')
    // Each field is sent when it changes, not at every prompt.
    expect(session.events.filter((event) => event.payload === 'conda=base')).toHaveLength(1)
  })
})

test.each(shells)(
  'the %s prompt never takes a folder laid out as a bare repository for one',
  async (kind, path) => {
    const home = tempRoot()
    const inner = join(home, 'repo', 'inner')
    mkdirSync(inner, { recursive: true })
    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(['git', '-C', cwd, ...args], { env: { ...process.env, HOME: home } })
    git(join(home, 'repo'), 'init', '-q', '-b', 'main')
    git(inner, 'init', '-q', '--bare', '-b', 'main')
    writeFileSync(
      join(inner, 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n'
    )
    writeFileSync(join(inner, 'new.txt'), 'x\n')
    const session = await runShell(kind, path, home, ['cd repo', 'cd inner', 'exit'])
    const status = session.events.filter(
      (event) => event.kind === 'X' && event.payload.startsWith('gitstatus=')
    )
    expect(status.map((event) => event.payload)).toEqual(['gitstatus= 1', 'gitstatus= 0'])
    // Only the checkout itself is looked up for a pull request.
    const lookedUp = readdir(join(session.root, 'shell-integration', 'cache')).filter((name) =>
      name.endsWith('@main')
    )
    expect(lookedUp).toEqual([`${realpathSync(join(home, 'repo')).replaceAll('/', '%')}@main`])
  }
)

test('the pull request lookup passes the branch as a name, never as a gh option', () => {
  const home = tempRoot()
  const bin = join(home, 'bin')
  mkdirSync(bin)
  const recorded = join(home, 'args')
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${recorded}"\necho 7\n`, {
    mode: 0o755,
  })
  const script = join(home, 'pr.sh')
  writeFileSync(script, wrapperFiles().find(([path]) => path === 'pr.sh')![1])
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: home, env })
  Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://github.com/acme/app.git'], {
    cwd: home,
    env,
  })
  Bun.spawnSync(['sh', script, home, '--web', join(home, 'out')], { env })
  expect(readFileSync(recorded, 'utf8').trimEnd().split('\n').slice(-2)).toEqual(['--', '--web'])
  expect(readFileSync(join(home, 'out'), 'utf8').trimEnd().split('\n').at(-1)).toBe('7')
})

test.each(shells)(
  'the %s prompt runs jj only where the repository stores no settings of its own',
  async (kind, path) => {
    const home = tempRoot()
    const calls = join(home, 'calls')
    mkdirSync(join(home, 'bin'))
    writeFileSync(
      join(home, 'bin', 'jj'),
      `#!/bin/sh\npwd -P >> "${calls}"\necho 'main abcd1234'\n`,
      { mode: 0o755 }
    )
    /** A jj folder; `repo` is the text of a second workspace's `.jj/repo` file. */
    const workspace = (name: string, repo?: string) => {
      const dir = join(home, name, '.jj')
      mkdirSync(repo === undefined ? join(dir, 'repo') : dir, { recursive: true })
      if (repo !== undefined) writeFileSync(join(dir, 'repo'), repo)
      return dir
    }
    workspace('plain')
    workspace('second', '../../plain/.jj/repo')
    workspace('absolute', join(home, 'plain', '.jj', 'repo'))
    writeFileSync(join(workspace('own'), 'repo', 'config.toml'), '')
    symlinkSync('missing', join(workspace('linked'), 'repo', 'config.toml'))
    writeFileSync(join(workspace('workspace'), 'workspace-config.toml'), '')
    writeFileSync(
      join(workspace('second-own', '../../plain/.jj/repo'), 'workspace-config.toml'),
      ''
    )
    workspace('second-of-own', '../../own/.jj/repo')
    workspace('newline', '../../plain/.jj/repo\n')
    workspace('empty', '')
    workspace('gone', '../../nowhere')
    mkdirSync(join(home, 'bare', '.jj'), { recursive: true })
    // A link from a folder of one repository into another: the one that was checked is read.
    mkdirSync(join(home, 'own', 'inner'))
    workspace('outer')
    symlinkSync(join(home, 'own', 'inner'), join(home, 'outer', 'link'))

    const refused = ['own', 'linked', 'workspace', 'second-own', 'second-of-own']
    const unexpected = ['newline', 'empty', 'gone', 'bare']
    const session = await runShell(kind, path, home, [
      'export PATH="$HOME/bin:$PATH"',
      ...['plain', 'second', 'absolute', ...refused, ...unexpected, 'outer/link'].map(
        (name) => `cd "$HOME/${name}"`
      ),
      'exit',
    ])
    expect(readFileSync(calls, 'utf8').trimEnd().split('\n')).toEqual(
      ['plain', 'second', 'absolute', 'outer'].map((name) => join(realpathSync(home), name))
    )
    const shown = session.events.filter(
      (event) => event.kind === 'X' && event.payload.startsWith('vcs=')
    )
    expect(shown.map((event) => event.payload)).toEqual([
      'vcs=jj:main abcd1234',
      'vcs=jj:jj',
      'vcs=jj:main abcd1234',
    ])
  }
)

test.each(shells)(
  'the %s prompt also runs jj where the only settings are the ones jj wrote itself',
  async (kind, path) => {
    const home = tempRoot()
    const calls = join(home, 'calls')
    mkdirSync(join(home, 'bin'))
    writeFileSync(
      join(home, 'bin', 'jj'),
      `#!/bin/sh\npwd -P >> "${calls}"\necho 'main abcd1234'\n`,
      { mode: 0o755 }
    )
    const own = '[revset-aliases]\n"trunk()" = "main@origin"\n'
    const schema = (url: string) => `#:schema ${url}/latest/config-schema.json\n\n`
    const settings = (name: string) => {
      mkdirSync(join(home, name, '.jj', 'repo'), { recursive: true })
      return join(home, name, '.jj', 'repo', 'config.toml')
    }
    const moved = (base: string, id: string, content: string) => {
      const dir = join(home, base, 'jj', 'repos', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'config.toml'), content)
      return join(dir, 'config.toml')
    }
    const id = (digit: string) => digit.repeat(20)
    const files = {
      'own-plain': own,
      'own-schema': schema('https://docs.jj-vcs.dev') + own,
      'own-schema-old': schema('https://jj-vcs.github.io/jj') + own,
      'own-names': '[revset-aliases]\n"trunk()" = "release/2.x@my-fork"\n',
      'more-lines': `${own}[ui]\npaginate = "never"\n`,
      'more-comment': `${own}# note\n`,
      'more-before': `[ui]\npaginate = "never"\n${own}`,
      'more-same-line': '[revset-aliases]\n"trunk()" = "main@origin" # note\n',
      'more-revset': '[revset-aliases]\n"trunk()" = "latest(main@origin)"\n',
      'more-table': '[aliases]\n"trunk()" = "main@origin"\n',
      'more-schema': schema('https://example.com') + own,
      'more-return': own.replaceAll('\n', '\r\n'),
      'more-half': '[revset-aliases]\n',
      'more-far': `${own}${'\n'.repeat(1024)}[ui]\npaginate = "never"\n`,
      // The part that is read ends exactly where the default lines would.
      'more-long': `[revset-aliases]\n"trunk()" = "main@${'a'.repeat(1024 - 17 - 18 - 1)}"\n[ui]\n`,
    }
    for (const [name, content] of Object.entries(files)) writeFileSync(settings(name), content)
    symlinkSync(moved('.config', id('a'), own), settings('own-linked'))
    symlinkSync(moved('.config', id('b'), `${own}[ui]\n`), settings('link-more'))
    symlinkSync(moved('.config', 'c', own), settings('link-short'))
    symlinkSync(moved('elsewhere', id('d'), own), settings('link-elsewhere'))
    symlinkSync(join(home, '.config', 'jj', 'repos', id('e'), 'config.toml'), settings('link-gone'))
    symlinkSync(
      join(home, '.config', 'jj', 'repos') + `/../repos/${id('a')}/config.toml`,
      settings('link-dots')
    )
    symlinkSync(join(home, 'own-plain', '.jj', 'repo', 'config.toml'), settings('link-inside'))
    mkdirSync(settings('folder'))

    const names = [
      ...Object.keys(files),
      'own-linked',
      'link-more',
      'link-short',
      'link-elsewhere',
      'link-gone',
      'link-dots',
      'link-inside',
      'folder',
    ]
    await runShell(kind, path, home, [
      'export PATH="$HOME/bin:$PATH"',
      ...names.map((name) => `cd "$HOME/${name}"`),
      // The person's settings folder may be named by XDG_CONFIG_HOME.
      'export XDG_CONFIG_HOME="$HOME/elsewhere"',
      'cd "$HOME/link-elsewhere"',
      'cd "$HOME/own-linked"',
      'exit',
    ])
    expect(readFileSync(calls, 'utf8').trimEnd().split('\n')).toEqual(
      [...names.filter((name) => name.startsWith('own-')), 'link-elsewhere'].map((name) =>
        join(realpathSync(home), name)
      )
    )
  }
)

function snapshot(home: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdir(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (!/fish_variables|generated_completions|history/.test(path))
        files[path] = readFileSync(path, 'utf8')
    }
  }
  walk(home)
  return files
}

test.each(shells)(
  'the %s prompt shows the branch of a bare repository and nothing else from it',
  async (kind, path) => {
    const home = tempRoot()
    Bun.spawnSync(['git', '-C', home, 'init', '-q', '--bare', '-b', 'main', 'own.git'])
    const session = await runShell(kind, path, home, ['cd own.git', 'exit'])
    const payloads = (name: string) =>
      session.events.filter((event) => event.kind === name).map((event) => event.payload)
    expect(payloads('G')).toContain('main')
    // A count of no changes, and neither a diff nor a pull request.
    const chips = payloads('X').filter((payload) => /^(gitstatus|gitdiff|pr)=./.test(payload))
    expect(chips).toEqual(['gitstatus= 0'])
  }
)

const zsh = which('zsh')
describe.skipIf(!zsh)('zsh wrapper with a moved ZDOTDIR', () => {
  test('follows a ZDOTDIR the person’s .zshenv sets, and hands ZDOTDIR back afterwards', async () => {
    const home = tempRoot()
    mkdirSync(join(home, '.config', 'zsh'), { recursive: true })
    writeFileSync(join(home, '.zshenv'), 'export ZDOTDIR="$HOME/.config/zsh"\n')
    writeFileSync(join(home, '.config', 'zsh', '.zshrc'), 'export OWN_RC=moved\n')
    const session = await runShell('zsh', zsh!, home, ['echo "rc=$OWN_RC zd=$ZDOTDIR"', 'exit'])
    expect(session.output).toContain(`rc=moved zd=${home}/.config/zsh`)
  })

  test('leaves ZDOTDIR unset when the person never set it', async () => {
    const home = tempRoot()
    const session = await runShell('zsh', zsh!, home, ['echo "zd=${ZDOTDIR-unset}"', 'exit'])
    expect(session.output).toContain('zd=unset')
  })
})

const ran = (session: Session) =>
  session.events
    .filter((event) => event.kind === 'C' || event.kind === 'D')
    .map((event) => `${event.kind}:${event.payload}`)

describe.skipIf(!zsh)('zsh wrapper beside the person’s own setup', () => {
  test('keeps the person’s history file, not one in the wrapper’s folder', async () => {
    const home = tempRoot()
    // macOS's /etc/zshrc runs between .zprofile and .zshrc and sets HISTFILE from ZDOTDIR, which
    // is the wrapper's folder then.
    writeFileSync(join(home, '.zprofile'), 'HISTFILE="$_adea_dir/.zsh_history"\n')
    const session = await runShell('zsh', zsh!, home, ['echo "h=$HISTFILE"', 'exit'])
    expect(session.output).toContain(`h=${home}/.zsh_history`)
  })

  test.each([
    ['nounset', 'setopt nounset'],
    ['ksh_arrays', 'setopt ksh_arrays'],
    ['a global alias', "alias -g C='| wc -l'\nalias -g P='| cat'"],
  ])('reports commands with %s in .zshrc', async (_name, rc) => {
    const home = tempRoot()
    writeFileSync(join(home, '.zshrc'), `${rc}\n`)
    const session = await runShell('zsh', zsh!, home, ['false', 'exit'])
    expect(ran(session)).toEqual(['C:false', 'D:1', 'C:exit'])
    expect(session.output).not.toMatch(/_adea_\w+:\d+:/)
  })

  test('set -e typed at the prompt does not end the shell', async () => {
    const session = await runShell('zsh', zsh!, tempRoot(), ['set -e', 'true', 'exit'])
    expect(ran(session)).toEqual(['C:set -e', 'D:0', 'C:true', 'D:0', 'C:exit'])
  })

  test('stops powerlevel10k from drawing its prompt over the empty one', async () => {
    const home = tempRoot()
    // Its hook, as the theme installs it: last in the list, setting the prompt again.
    writeFileSync(
      join(home, '.zshrc'),
      `_p9k_precmd() { precmd_functions=(\${precmd_functions:#_p9k_precmd} _p9k_precmd); PROMPT='p10k> ' }
powerlevel10k_plugin_unload() { precmd_functions=(\${precmd_functions:#_p9k_precmd}); PROMPT='%m%# ' }
precmd_functions+=(_p9k_precmd)\n`
    )
    const session = await runShell('zsh', zsh!, home, ['true', 'exit'])
    expect(ran(session)).toEqual(['C:true', 'D:0', 'C:exit'])
    expect(session.output).not.toContain('p10k>')
  })
})

const bash = which('bash')
describe.skipIf(!bash)('bash wrapper beside the person’s own setup', () => {
  const run = (rc: string, lines: string[]) => {
    const home = tempRoot()
    writeFileSync(join(home, '.bash_profile'), `${rc}\n`)
    return runShell('bash', bash!, home, lines)
  }

  test('leaves $_ to the command that reads it', async () => {
    const session = await run('', ['mkdir made', 'cd $_ && pwd', 'exit'])
    expect(session.output).toMatch(/\/made\r\n/)
    expect(ran(session)).toEqual(['C:mkdir made', 'D:0', 'C:cd $_ && pwd', 'D:0', 'C:exit'])
  })

  test.each([
    ['a PROMPT_COMMAND that ends in ";"', 'PROMPT_COMMAND="history -a; $PROMPT_COMMAND"'],
    ['an array PROMPT_COMMAND', 'PROMPT_COMMAND=("history -a" "true")'],
    ['set -u', 'set -u'],
    ['a changed IFS', "IFS=';0'"],
    ['set -o posix', 'set -o posix'],
    ['set +o history', 'set +o history'],
  ])('reports commands with %s in the startup file', async (_name, rc) => {
    const session = await run(rc, ['false', 'exit'])
    expect(ran(session)).toEqual(['C:false', 'D:1', 'C:exit'])
    expect(session.output).not.toContain('bash:')
  })

  test('set -e typed at the prompt does not end the shell', async () => {
    const session = await run('', ['set -e', 'true', 'exit'])
    expect(ran(session)).toEqual(['C:set -e', 'D:0', 'C:true', 'D:0', 'C:exit'])
  })

  test('tells the exit code of a ( subshell ) and of a line kept out of the history', async () => {
    const session = await run('HISTCONTROL=ignoreboth', ['echo one', ' false', '(exit 3)', 'exit'])
    expect(ran(session)).toEqual([
      'C:echo one',
      'D:0',
      'C:false',
      'D:1',
      'C:(exit 3)',
      'D:3',
      'C:exit',
    ])
  })

  test('keeps reporting after PROMPT_COMMAND is added to or replaced', async () => {
    const session = await run('PROMPT_COMMAND="true"', [
      'PROMPT_COMMAND="$PROMPT_COMMAND; true added"',
      'false',
      'source ~/.bash_profile',
      '(exit 4)',
      'exit',
    ])
    expect(ran(session)).toEqual([
      'C:PROMPT_COMMAND="$PROMPT_COMMAND; true added"',
      'D:0',
      'C:false',
      'D:1',
      'C:source ~/.bash_profile',
      'D:0',
      'C:(exit 4)',
      'D:4',
      'C:exit',
    ])
  })

  test('an exported PROMPT_COMMAND gives a child bash no hooks it does not have', async () => {
    const session = await run('export PROMPT_COMMAND="true"', [
      'echo exit | bash --norc -i 2>&1 | grep -c _adea_',
      'exit',
    ])
    expect(session.output).toContain('grep -c _adea_\x070\r\n')
  })
})

test.each(shells)('%s tells the start of a command longer than an event', async (kind, path) => {
  const long = `echo "${'é'.repeat(3000)}" | wc -m`
  const session = await runShell(kind, path, tempRoot(), [long, 'exit'], { LANG: 'C.UTF-8' })
  expect(ran(session).slice(0, 3)).toEqual([`C:${long.slice(0, 2000)}`, 'D:0', 'C:exit'])
})

// The pane draws a block's frame to the row its end is on and shares the blank row under it with
// the next frame, so output with no final newline had the frame drawn through its last row.
test.each(shells)(
  '%s ends a command on a fresh row, with one blank row after it',
  async (kind, path) => {
    const lines = [`printf 'a\\nb'`, `printf 'c\\n'`, 'true', `printf '%120s' wide`, 'exit']
    const { output } = await runShell(kind, path, tempRoot(), lines)
    const ends = output
      .split('\x1b]6974;C;')
      .slice(1, lines.length)
      .map((block) => {
        const [printed, after] = block.slice(block.indexOf('\x07') + 1).split('\x1b]6974;D;0\x07')
        expect(after!.startsWith('\r\n')).toBe(true)
        let row = 0
        let column = 0
        // oxlint-disable-next-line no-control-regex
        for (const char of printed!.replace(/\x1b(?:7|\[[0-9;?=]*[A-Za-z]|\][^\x07]*\x07)/g, '')) {
          if (char === '\r') column = 0
          else if (char === '\n') row += 1
          else if (column === 120) [row, column] = [row + 1, 1]
          else column += 1
        }
        return [row, column]
      })
    expect(ends).toEqual([
      [2, 0],
      [1, 0],
      [0, 0],
      [1, 0],
    ])
  }
)

// Herdr Core keeps the alternate screen until something leaves it, so a killed program's last
// picture stayed up, without a prompt, in every pane and after a reload.
test.each(shells)(
  '%s takes back the screen and the mouse from a program that left them on',
  async (kind, path) => {
    const lines = [`sh -c 'printf "\\033[?1049h\\033[?1003hpicture"; kill -9 $$'`, 'exit']
    const { output } = await runShell(kind, path, tempRoot(), lines)
    const [printed] = output.split('\x1b]6974;C;')[1]!.split('\x1b]6974;D;137\x07')
    const ended = printed!.slice(printed!.lastIndexOf('picture'))
    expect(ended).toContain('\x1b7\x1b[?1049l')
    expect(ended).toContain('\x1b[?1003l')
  }
)
