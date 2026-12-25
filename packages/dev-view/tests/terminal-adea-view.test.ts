// Adea view building blocks: agent detection, input suggestions, the block
// tracker over xterm markers, and the new device preferences.
import { describe, expect, test } from 'bun:test'

import { Terminal } from '@xterm/xterm'

import { commandWords, detectCliAgent } from '../src/terminal/agents'
import { launchableHarnesses } from '../src/terminal/harness-launch'
import {
  harnessCommand,
  withLaunchDefaults,
  type LaunchAdditionsTable,
} from '../src/terminal/launch-defaults'
import {
  applyCompletion,
  commonPrefix,
  completionsAt,
  ghostSuggestion,
  inlineSuggestion,
  pathSuggestion,
  pathWord,
  typedPath,
  rememberCommand,
} from '../src/terminal/completions'
import {
  agentToolbarSide,
  DEFAULT_TOOLBAR_PREFERENCES,
  isDefaultAgentToolbar,
  resetAgentToolbar,
  setAgentToolbarSide,
  moveAgentToolbarItem,
  parseToolbarPreferences,
  placeAgentToolbarItem,
  setAgentToolbarItem,
  setTerminalAppearance,
  setTerminalView,
} from '../src/terminal/toolbar-preferences'
import {
  blockMarkdown,
  commandPayload,
  createBlockTracker,
  displayPath,
  folderName,
  formatDuration,
  parseShellEvent,
} from '../src/terminal/command-blocks'

const wordAt = (draft: string, powershell = false) =>
  completionsAt(draft, draft.length, { history: [], powershell })

describe('CLI agent detection', () => {
  test('names agents however they are started', () => {
    expect(detectCliAgent('claude')).toEqual({ id: 'claude-code', name: 'Claude Code' })
    expect(detectCliAgent('pi --model sonnet')?.id).toBe('pi')
    expect(detectCliAgent('/opt/homebrew/bin/codex exec "fix it"')?.name).toBe('Codex')
    expect(detectCliAgent('FOO=1 npx @openai/codex@latest')?.id).toBe('codex')
    expect(detectCliAgent('bunx @anthropic-ai/claude-code')?.id).toBe('claude-code')
    expect(detectCliAgent('pnpm dlx opencode')?.id).toBe('opencode')
    expect(detectCliAgent('env FOO=1 gemini')?.name).toBe('Gemini CLI')
  })

  test('other commands are not agents', () => {
    expect(detectCliAgent('ls -la')).toBeUndefined()
    expect(detectCliAgent('git commit -m "claude"')).toBeUndefined()
    expect(detectCliAgent('')).toBeUndefined()
    expect(commandWords(`echo 'a b' "c d" e; f`)).toEqual(['echo', 'a b', 'c d', 'e'])
  })
})

describe('input suggestions', () => {
  const history = ['git push -u origin main', 'git status', 'bun test', 'git pull']

  test('ghost text comes from the newest matching command', () => {
    expect(ghostSuggestion('git p', history)).toBe('ush -u origin main')
    expect(ghostSuggestion('git status', history)).toBe('')
    expect(ghostSuggestion('', history)).toBe('')
    expect(ghostSuggestion('a\nb', ['a\nbc'])).toBe('')
  })

  test('without a remembered command, the word under the caret completes inline', () => {
    // History first, then commands and subcommands nobody has typed here yet.
    expect(inlineSuggestion('git p', history)).toBe('ush -u origin main')
    expect(inlineSuggestion('dock', [])).toBe('er')
    expect(inlineSuggestion('git rebas', [])).toBe('e')
    // An empty word or a finished one suggests nothing.
    expect(inlineSuggestion('git ', [])).toBe('')
    expect(inlineSuggestion('', [])).toBe('')
  })

  test('a path word completes to the first matching file or folder', () => {
    const paths = [
      { value: 'src/terminal', directory: true },
      { value: 'src/term.ts', directory: false },
    ]
    expect(pathSuggestion('src/te', paths)).toBe('rminal/')
    expect(pathSuggestion('src/term.', paths)).toBe('ts')
    expect(pathSuggestion('', paths)).toBe('')
    // A folder on Windows already ends in its separator.
    expect(pathSuggestion('sr', [{ value: 'src\\', directory: true }])).toBe('c\\')
  })

  // `rm my` completed to `rm my notes.txt`, which removes `my` and `notes.txt`.
  test('a completed path is one word for the shell', () => {
    expect(pathWord('src/my notes (1).txt', false)).toBe('src/my\\ notes\\ \\(1\\).txt')
    expect(pathWord("~/it's", false)).toBe("~/it\\'s")
    expect(pathWord('src/été-1.ts', false)).toBe('src/été-1.ts')
    expect(pathWord("C:\\my dir\\it's", true)).toBe("'C:\\my dir\\it''s'")
    expect(pathWord('C:\\src\\a.ts', true)).toBe('C:\\src\\a.ts')
  })

  test('a word goes on past an escaped or quoted space', () => {
    expect(wordAt('cat my\\ no')).toMatchObject({ start: 4, word: 'my\\ no' })
    expect(typedPath('my\\ no', false)).toBe('my no')
    expect(wordAt('cat "my no')).toMatchObject({ start: 4, word: '"my no' })
    expect(typedPath('"my no', false)).toBe('my no')
    expect(wordAt("cat 'a b' c")).toMatchObject({ start: 10, word: 'c' })
    expect(wordAt("cd 'C:\\my dir\\'su", true)).toMatchObject({ start: 3 })
    expect(typedPath("'C:\\my dir\\'su", true)).toBe('C:\\my dir\\su')
    expect(wordAt('cd C:\\ x', true).word).toBe('x')
    // Names that part at an escaped character share no lone backslash.
    const items = ['my\\ a', 'my\\(b'].map((value) => ({ value, detail: 'file' as const }))
    expect(commonPrefix(items)).toBe('my')
  })

  test('first words complete to commands, later words to subcommands and history', () => {
    const first = completionsAt('gi', 2, { history })
    expect(first.items[0]).toEqual({ value: 'git', detail: 'history' })
    expect(first).toMatchObject({ start: 0, end: 2, word: 'gi' })
    const sub = completionsAt('git st', 6, { history })
    expect(sub.items.map((item) => item.value)).toEqual(['status', 'stash'])
    expect(sub.start).toBe(4)
    const afterPipe = completionsAt('ls | gr', 7, { history: [] })
    expect(afterPipe.items.map((item) => item.value)).toContain('grep')
  })

  test('applying a completion and the shared prefix', () => {
    expect(applyCompletion('git st', { start: 4, end: 6 }, 'status')).toEqual({
      draft: 'git status ',
      cursor: 11,
    })
    expect(applyCompletion('git st --x', { start: 4, end: 6 }, 'stash', false).draft).toBe(
      'git stash --x'
    )
    expect(
      commonPrefix([
        { value: 'checkout', detail: 'subcommand' },
        { value: 'cherry-pick', detail: 'subcommand' },
      ])
    ).toBe('che')
    expect(rememberCommand(['a', 'b', 'c'], ' b ')).toEqual(['b', 'a', 'c'])
  })
})

// ── Block tracker over a fake xterm ──────────────────────────────────────────

type FakeMarker = { line: number; isDisposed: boolean; dispose(): void; onDispose(): void }

function fakeTerminal(lines: string[]) {
  let cursorLine = 0
  const markers: FakeMarker[] = []
  const decorations: Array<{
    line: number
    height: number
    disposed: boolean
    element: HTMLElementLike
  }> = []
  type HTMLElementLike = {
    classList: { add(): void }
    dataset: Record<string, string>
    style: { height: string; translate: string }
  }
  const terminal = {
    cols: 80,
    get buffer() {
      const buffer = {
        baseY: 0,
        cursorY: cursorLine,
        getLine: (index: number) =>
          index < lines.length
            ? { translateToString: () => lines[index]!, isWrapped: lines[index]!.startsWith('~') }
            : undefined,
      }
      return { normal: buffer, active: buffer }
    },
    registerMarker: (offset = 0): FakeMarker => {
      const marker: FakeMarker = {
        line: cursorLine + offset,
        isDisposed: false,
        dispose() {
          marker.isDisposed = true
        },
        onDispose() {},
      }
      markers.push(marker)
      return marker
    },
    registerDecoration: (options: { marker: FakeMarker; height: number }) => {
      // xterm sizes a decoration's element to its rows: 18px a row here.
      const element: HTMLElementLike = {
        classList: { add() {} },
        dataset: {},
        style: { height: `${options.height * 18}px`, translate: '' },
      }
      const decoration = {
        line: options.marker.line,
        height: options.height,
        disposed: false,
        element,
        dispose() {
          decoration.disposed = true
        },
        onRender(callback: (element: HTMLElementLike) => void) {
          callback(element)
        },
      }
      decorations.push(decoration)
      return decoration
    },
  }
  return {
    terminal: terminal as never,
    moveTo(line: number) {
      cursorLine = line
    },
    live: () => decorations.filter((decoration) => !decoration.disposed),
    /** Every frame made so far, the replaced ones included. */
    made: () => decorations.length,
    /** What a screen and scrollback clear (CSI 2J/3J) does to every marker: xterm disposes them. */
    clearScrollback() {
      for (const marker of markers) marker.dispose()
    },
  }
}

describe('block tracker', () => {
  test('a running command survives a program clearing the screen and scrollback', () => {
    const fake = fakeTerminal(['', 'agy', '', ''])
    const tracker = createBlockTracker(fake.terminal)
    fake.moveTo(1)
    tracker.apply({ kind: 'A' })
    fake.moveTo(2)
    tracker.apply({ kind: 'C', command: 'agy' })
    // An agent TUI redraws after a resize with CSI 2J + 3J: the prompt line's marker is gone.
    fake.clearScrollback()
    tracker.decorate(undefined)
    expect(tracker.current()).toMatchObject({ state: 'running', command: 'agy', top: -1 })
    expect(tracker.blockAt(0)).toBeUndefined()
    // It finishes and the next prompt replaces it as the newest block.
    tracker.apply({ kind: 'D', exitCode: 0 })
    expect(tracker.current()?.state).not.toBe('running')
    fake.moveTo(3)
    tracker.apply({ kind: 'A' })
    expect(tracker.blocks().map((block) => block.state)).toEqual(['prompt'])
  })

  test('a finished block whose lines were cleared is dropped', () => {
    const fake = fakeTerminal(['', 'ls', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'A' })
    tracker.apply({ kind: 'C', command: 'ls' })
    tracker.apply({ kind: 'D', exitCode: 0 })
    fake.clearScrollback()
    tracker.decorate(undefined)
    expect(tracker.current()).toBeUndefined()
  })

  test('prompt context fields are set by X events and cleared by an empty value', () => {
    const tracker = createBlockTracker(fakeTerminal(['']).terminal)
    tracker.apply({ kind: 'X', field: 'conda', value: 'base' })
    tracker.apply({ kind: 'X', field: 'venv', value: 'app' })
    tracker.apply({ kind: 'X', field: 'venv', value: '' })
    expect(tracker.context()).toEqual({ conda: 'base' })
  })

  test('the first command after attaching gets its frame, from the row its text starts on', () => {
    // The host replays the prompt before Core's first paint, which clears the screen under it.
    const fake = fakeTerminal(['old', 'echo a', '~long tail', 'echo b', 'a', 'b', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'bash', promptMode: 'adea' })
    tracker.apply({ kind: 'A' })
    fake.clearScrollback()
    fake.moveTo(4)
    tracker.apply({ kind: 'C', command: 'echo a long tail\necho b' })
    fake.moveTo(6)
    tracker.apply({ kind: 'D', exitCode: 0 })
    expect(tracker.blocks()).toMatchObject([{ state: 'done', top: 1, bottom: 6 }])
    expect(fake.live()).toMatchObject([{ line: 1, height: 6 }])
  })

  test('a first command of several lines is framed from its first line', () => {
    // The shell reports the line breaks as spaces.
    const fake = fakeTerminal(['old', '', 'echo one', 'echo two', 'one', 'two', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'bash', promptMode: 'adea' })
    fake.moveTo(4)
    tracker.apply({ kind: 'C', command: 'echo one echo two' })
    expect(tracker.blocks()).toMatchObject([{ state: 'running', top: 2 }])
  })

  test('the first command of a new shell makes a block though its prompt came before the pane', () => {
    const fake = fakeTerminal(['ls', 'a.txt', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'zsh', promptMode: 'adea' })
    fake.moveTo(1)
    expect(tracker.apply({ kind: 'C', command: 'ls' })).toBe(true)
    fake.moveTo(2)
    tracker.apply({ kind: 'D', exitCode: 0 })
    const [block] = tracker.blocks()
    expect(block).toMatchObject({ state: 'done', command: 'ls', top: 0, bottom: 2 })
    expect(tracker.outputText(block!.id)).toBe('a.txt')
  })

  test('a prompt, a command and its exit make one block with its output', () => {
    const fake = fakeTerminal(['', 'ls', 'a.txt', 'b.txt', '', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'P', cwd: '/Users/me/src' })
    tracker.apply({ kind: 'G', branch: 'main' })
    fake.moveTo(1)
    expect(tracker.apply({ kind: 'A' })).toBe(true)
    fake.moveTo(2)
    tracker.apply({ kind: 'C', command: 'ls' }, 1000)
    fake.moveTo(4)
    tracker.apply({ kind: 'D', exitCode: 0 }, 1250)
    const [block] = tracker.blocks()
    expect(block).toMatchObject({
      state: 'done',
      command: 'ls',
      cwd: '/Users/me/src',
      branch: 'main',
      exitCode: 0,
      durationMs: 250,
      top: 1,
      bottom: 4,
    })
    expect(tracker.outputText(block!.id)).toBe('a.txt\nb.txt')
    expect(tracker.blockAt(3)?.id).toBe(block!.id)
    expect(tracker.blockAt(0)).toBeUndefined()
    const frame = fake.live().at(-1)!
    expect(frame.height).toBe(3)
    expect(frame.element.dataset.exit).toBe('ok')
  })

  test('in ADEA prompt mode each frame has half a row of space above and below', () => {
    const fake = fakeTerminal(['ls', 'a.txt', '', 'pwd', '/x', '', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'zsh', promptMode: 'adea' })
    fake.moveTo(0)
    tracker.apply({ kind: 'A' })
    fake.moveTo(1)
    tracker.apply({ kind: 'C', command: 'ls' })
    fake.moveTo(2)
    tracker.apply({ kind: 'D', exitCode: 0 })
    // The wrapper's blank row is line 2; the next prompt starts on line 3.
    fake.moveTo(3)
    tracker.apply({ kind: 'A' })
    const [first, second] = fake.live()
    // Lines 0-1 plus the blank row, half a row up: half a row above "ls", half under "a.txt".
    expect(first!.height).toBe(3)
    expect(first!.element.style.translate).toBe('0 -9px')
    // The next frame starts where the first ends, in the middle of the blank row.
    expect(second!.line - 0.5).toBe(first!.line + first!.height - 0.5)
    expect(second!.element.style.translate).toBe('0 -9px')
  })

  // A shell's greeting, or a line left with Ctrl+C, had the next block's border drawn through it.
  test('a frame under a row with text starts at its own row and ends where it did', () => {
    const fake = fakeTerminal(['Welcome to fish', 'ls', 'a.txt', '', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'fish', promptMode: 'adea' })
    fake.moveTo(1)
    tracker.apply({ kind: 'A' })
    fake.moveTo(2)
    tracker.apply({ kind: 'C', command: 'ls' })
    fake.moveTo(3)
    tracker.apply({ kind: 'D', exitCode: 0 })
    const [frame] = fake.live()
    expect(frame!.element.style.translate).toBe('')
    expect(frame!.element.style.height).toBe('45px')
  })

  test('shell prompt mode keeps every frame on its rows', () => {
    const fake = fakeTerminal(['ls', 'a.txt', 'pwd', ''])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'zsh', promptMode: 'shell' })
    fake.moveTo(0)
    tracker.apply({ kind: 'A' })
    fake.moveTo(1)
    tracker.apply({ kind: 'C', command: 'ls' })
    fake.moveTo(2)
    tracker.apply({ kind: 'D', exitCode: 0 })
    tracker.apply({ kind: 'A' })
    expect(fake.live().map((frame) => frame.element.style.translate)).toEqual(['', ''])
  })

  test('an empty Enter replaces the prompt block; wrapped lines join', () => {
    const fake = fakeTerminal(['', '', 'cat x', 'long line', '~continued', ''])
    const tracker = createBlockTracker(fake.terminal)
    fake.moveTo(0)
    tracker.apply({ kind: 'A' })
    fake.moveTo(1)
    tracker.apply({ kind: 'A' })
    expect(tracker.blocks()).toHaveLength(1)
    fake.moveTo(2)
    tracker.apply({ kind: 'A' })
    fake.moveTo(3)
    tracker.apply({ kind: 'C', command: 'cat x' })
    fake.moveTo(5)
    tracker.apply({ kind: 'D', exitCode: 2 })
    const block = tracker.current()!
    expect(tracker.outputText(block.id)).toBe('long line~continued')
    expect(fake.live().at(-1)!.element.dataset.exit).toBe('error')
  })

  test('a command remakes only the frames it changed, however many blocks came before', () => {
    const fake = fakeTerminal([])
    const tracker = createBlockTracker(fake.terminal)
    tracker.apply({ kind: 'S', shell: 'zsh', promptMode: 'adea' })
    const run = (index: number) => {
      fake.moveTo(index * 3)
      tracker.apply({ kind: 'A' })
      tracker.decorate(undefined)
      fake.moveTo(index * 3 + 1)
      tracker.apply({ kind: 'C', command: `echo ${index}` })
      tracker.decorate(undefined)
      fake.moveTo(index * 3 + 2)
      tracker.apply({ kind: 'D', exitCode: 0 })
      tracker.decorate(undefined)
    }
    for (let index = 0; index < 5; index++) run(index)
    const early = fake.made()
    run(5)
    const first = fake.made() - early
    for (let index = 6; index < 205; index++) run(index)
    const late = fake.made()
    run(205)
    expect(fake.made() - late).toBe(first)
    expect(fake.live()).toHaveLength(206)
    // Selecting a block redraws the one that lost the selection and the one that got it.
    const [one, two] = tracker.blocks()
    tracker.decorate(one!.id)
    const before = fake.made()
    tracker.decorate(two!.id)
    expect(fake.made() - before).toBe(2)
    expect(fake.live().filter((frame) => frame.element.dataset.selected === 'true')).toHaveLength(1)
  })

  test('a screen clear lets go of the frames it erased', async () => {
    const terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
    // What xterm still holds and walks on every rendered frame; it has no public count.
    const {
      _core: { _decorationService: service },
    } = terminal as unknown as {
      _core: { _decorationService: { decorations: Iterable<unknown> } }
    }
    const held = () => [...service.decorations].length
    const write = (data: string) => new Promise<void>((done) => terminal.write(data, done))
    const tracker = createBlockTracker(terminal)
    const run = async (command: string, output: string) => {
      tracker.apply({ kind: 'A' })
      await write(`$ ${command}\r\n`)
      tracker.apply({ kind: 'C', command })
      await write(output)
      tracker.apply({ kind: 'D', exitCode: 0 })
    }
    for (let round = 0; round < 20; round++) {
      for (let index = 0; index < 4; index++) await run('echo', 'out\r\n')
      await run('clear', '\x1b[H\x1b[2J\x1b[3J')
      expect(held()).toBeLessThanOrEqual(1)
    }
    terminal.dispose()
  })

  test('events out of order change nothing', () => {
    const fake = fakeTerminal([''])
    const tracker = createBlockTracker(fake.terminal)
    expect(tracker.apply({ kind: 'C', command: 'x' })).toBe(false)
    expect(tracker.apply({ kind: 'D', exitCode: 1 })).toBe(false)
    expect(tracker.blocks()).toHaveLength(0)
  })
})

describe('shell events and formatting', () => {
  test('parses the renderer sequence bodies', () => {
    expect(parseShellEvent('C;ls -la; echo')).toEqual({ kind: 'C', command: 'ls -la; echo' })
    expect(parseShellEvent('D;127')).toEqual({ kind: 'D', exitCode: 127 })
    expect(parseShellEvent('D;x')).toBeNull()
    expect(parseShellEvent('P;relative')).toBeNull()
    // Windows folders from the PowerShell wrapper: a drive or a UNC share, never drive-relative.
    expect(parseShellEvent('P;C:\\work\\adea')).toEqual({ kind: 'P', cwd: 'C:\\work\\adea' })
    expect(parseShellEvent('P;\\\\nas\\share')).toEqual({ kind: 'P', cwd: '\\\\nas\\share' })
    expect(parseShellEvent('P;C:work')).toBeNull()
    expect(parseShellEvent('S;zsh;adea')).toEqual({ kind: 'S', shell: 'zsh', promptMode: 'adea' })
    expect(parseShellEvent('S;powershell;adea;insert')).toEqual({
      kind: 'S',
      shell: 'powershell',
      promptMode: 'adea',
      inserts: true,
    })
    expect(parseShellEvent('A;')).toEqual({ kind: 'A' })
    expect(parseShellEvent('Q;')).toBeNull()
    expect(parseShellEvent('N;v24.22.2')).toEqual({ kind: 'N', version: 'v24.22.2' })
    // The host's worktree-relative folder: '.' is the root, '' outside the worktree.
    expect(parseShellEvent('W;.')).toEqual({ kind: 'W', relativePath: '' })
    expect(parseShellEvent('W;')).toEqual({ kind: 'W', relativePath: undefined })
    expect(parseShellEvent('W;src/app')).toEqual({ kind: 'W', relativePath: 'src/app' })
    expect(parseShellEvent('W;/abs')).toBeNull()
    expect(parseShellEvent('W;../up')).toBeNull()
  })

  test('the folder chip names the last folder of the path', () => {
    expect(folderName('/Users/me/src/app')).toBe('app')
    expect(folderName('/Users/me')).toBe('~')
    expect(folderName('/')).toBe('/')
    expect(folderName('/opt/x/')).toBe('x')
  })

  test('markdown share, durations and paths', () => {
    expect(blockMarkdown({ command: 'ls', exitCode: 0, durationMs: 1200, cwd: '/tmp' }, 'a')).toBe(
      '```console\n$ ls\na\n```\nin `/tmp` · exit 0 · 1.2s'
    )
    expect(blockMarkdown({ command: 'cat r.md' }, 'x\n```\ny')).toStartWith('````console')
    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(75_000)).toBe('1m 15s')
    // Seconds round up into the next minute, never to 60.
    expect(formatDuration(59_600)).toBe('1m 0s')
    expect(formatDuration(119_700)).toBe('2m 0s')
    expect(formatDuration(3_599_800)).toBe('1h 0m')
    expect(displayPath('/Users/me/src/app')).toBe('~/src/app')
    expect(displayPath('/opt/x')).toBe('/opt/x')
  })
})

describe('terminal preferences', () => {
  test('defaults to Adea view and survives damaged values', () => {
    expect(DEFAULT_TOOLBAR_PREFERENCES.view).toBe('adea')
    const parsed = parseToolbarPreferences(
      JSON.stringify({
        view: 'nope',
        appearance: { fontFamily: 'x;}', fontSize: 99, lineHeight: 1.4, cursorStyle: 'block' },
        agentToolbar: ['cwd', 'agent', 'cwd', 'bogus'],
        agentToolbarRevision: 1,
      })
    )
    expect(parsed.view).toBe('adea')
    expect(parsed.appearance).toEqual({
      lineHeight: 1.4,
      cursorStyle: 'block',
      cursorBlink: true,
      blockDensity: 'comfortable',
      screenReader: false,
    })
    expect(parsed.agentToolbar).toEqual(['cwd', 'agent'])
  })

  test('view, appearance and agent toolbar edits', () => {
    let preferences = setTerminalView(DEFAULT_TOOLBAR_PREFERENCES, 'shell')
    expect(preferences.view).toBe('shell')
    preferences = setTerminalAppearance(preferences, { cursorStyle: 'underline', lineHeight: 1.5 })
    expect(preferences.appearance).toMatchObject({ cursorStyle: 'underline', lineHeight: 1.5 })
    // The typeface is Appearance's Terminal font now; an older saved font is dropped.
    expect(
      Object.keys(setTerminalAppearance(preferences, { fontFamily: 'JetBrains Mono' }).appearance)
    ).not.toContain('fontFamily')
    // The default layout: folder, branch and prompt context on top; logo, attach, voice below.
    expect(agentToolbarSide(DEFAULT_TOOLBAR_PREFERENCES, 'top')).toEqual([
      'cwd',
      'branch',
      'gitstatus',
      'pr',
      'venv',
      'conda',
    ])
    expect(agentToolbarSide(DEFAULT_TOOLBAR_PREFERENCES, 'bottom')).toEqual([
      'agent',
      'attach',
      'voice',
    ])
    preferences = setAgentToolbarItem(preferences, 'branch', false)
    expect(preferences.agentToolbar).not.toContain('branch')
    preferences = setAgentToolbarItem(preferences, 'branch', true)
    expect(agentToolbarSide(preferences, 'top').slice(0, 2)).toEqual(['cwd', 'branch'])
    // A prompt chip turned on joins the top row.
    expect(agentToolbarSide(setAgentToolbarItem(preferences, 'k8s', true), 'top')).toContain('k8s')
    // An added chip lands on the bottom in catalog order.
    preferences = setAgentToolbarItem(preferences, 'elapsed', true)
    expect(agentToolbarSide(preferences, 'bottom')).toEqual(['agent', 'attach', 'voice', 'elapsed'])
    preferences = moveAgentToolbarItem(preferences, 'agent', 1)
    expect(agentToolbarSide(preferences, 'bottom').slice(0, 2)).toEqual(['attach', 'agent'])
    expect(moveAgentToolbarItem(preferences, 'cwd', -1)).toBe(preferences)
    preferences = setAgentToolbarSide(preferences, 'elapsed', 'top')
    expect(agentToolbarSide(preferences, 'top')).toContain('elapsed')
    expect(isDefaultAgentToolbar(preferences)).toBe(false)
    expect(isDefaultAgentToolbar(resetAgentToolbar(preferences))).toBe(true)
    // Restoring the toolbar keeps the view.
    expect(resetAgentToolbar(preferences).view).toBe('shell')
  })

  test('a dragged chip lands where it is dropped', () => {
    // Across rows, at a place among that row's chips.
    const start = {
      ...DEFAULT_TOOLBAR_PREFERENCES,
      agentToolbar: ['agent', 'attach', 'voice', 'cwd', 'branch'] as const,
      agentToolbarTop: ['cwd', 'branch'] as const,
    }
    let preferences = placeAgentToolbarItem(start, 'voice', 'top', 1)
    expect(agentToolbarSide(preferences, 'bottom')).toEqual(['agent', 'attach'])
    expect(agentToolbarSide(preferences, 'top')).toEqual(['cwd', 'voice', 'branch'])
    // Within a row.
    preferences = placeAgentToolbarItem(preferences, 'branch', 'top', 0)
    expect(agentToolbarSide(preferences, 'top')).toEqual(['branch', 'cwd', 'voice'])
    // A hidden chip becomes visible where it is dropped; an index past the end appends.
    preferences = placeAgentToolbarItem(preferences, 'elapsed', 'bottom', 99)
    expect(agentToolbarSide(preferences, 'bottom')).toEqual(['agent', 'attach', 'elapsed'])
    expect(preferences.agentToolbarTop).not.toContain('elapsed')
    // Dropping a chip on its own place changes nothing a reader would see.
    const same = placeAgentToolbarItem(preferences, 'agent', 'bottom', 0)
    expect(agentToolbarSide(same, 'bottom')).toEqual(agentToolbarSide(preferences, 'bottom'))
    expect(agentToolbarSide(same, 'top')).toEqual(agentToolbarSide(preferences, 'top'))
  })

  test('a saved left/right layout reads as bottom/top, and settings is no longer a chip', () => {
    const parsed = parseToolbarPreferences(
      JSON.stringify({
        agentToolbar: ['agent', 'voice', 'cwd', 'branch', 'settings'],
        agentToolbarRight: ['cwd', 'branch', 'settings'],
      })
    )
    // An older layout also picks up the prompt-context chips that joined the defaults, once.
    expect(agentToolbarSide(parsed, 'top')).toEqual([
      'cwd',
      'branch',
      'gitstatus',
      'pr',
      'venv',
      'conda',
    ])
    expect(agentToolbarSide(parsed, 'bottom')).toEqual(['agent', 'voice'])
    const hidden = setAgentToolbarItem(parsed, 'conda', false)
    expect(parseToolbarPreferences(JSON.stringify(hidden)).agentToolbar).not.toContain('conda')
  })
})

const requestAt = (draft: string) => completionsAt(draft, draft.length, { history: [] })

describe('path completion', () => {
  test('path words and path commands ask the host; other words do not', async () => {
    const { wantsPathCompletion } = await import('../src/terminal/completions')
    expect(wantsPathCompletion(requestAt('cat src/ma'), 'cat src/ma')).toBe(true)
    expect(wantsPathCompletion(requestAt('./sc'), './sc')).toBe(true)
    expect(wantsPathCompletion(requestAt('cd ~/Dev'), 'cd ~/Dev')).toBe(true)
    expect(wantsPathCompletion(requestAt('cd De'), 'cd De')).toBe(true)
    expect(wantsPathCompletion(requestAt('git st'), 'git st')).toBe(false)
    expect(wantsPathCompletion(requestAt('gi'), 'gi')).toBe(false)
    expect(wantsPathCompletion(requestAt('ls | grep x && vim RE'), 'ls | grep x && vim RE')).toBe(
      true
    )
  })

  test('the request is bound to the terminal and a refusal completes nothing', async () => {
    const { completeTerminalPath } = await import('../src/terminal/path-completion')
    const scope = {
      accountId: '11111111-1111-4111-8111-111111111111',
      workspaceId: '22222222-2222-4222-8222-222222222222',
      runtimeNodeId: '33333333-3333-4333-8333-333333333333',
    }
    const terminal = { id: '44444444-4444-4444-8444-444444444444', generation: 3 }
    const seen: unknown[] = []
    const items = await completeTerminalPath({
      scope,
      terminal,
      prefix: 'src/',
      execute: async (command) => {
        seen.push(command)
        return { ok: true, value: { items: [{ value: 'src/a.ts', directory: false }] } } as never
      },
    })
    expect(items).toEqual([{ value: 'src/a.ts', directory: false }])
    expect(seen[0]).toMatchObject({
      operation: 'dev.terminal.pathComplete',
      resource: { kind: 'terminal', id: terminal.id, generation: 3 },
      body: { terminalId: terminal.id, expectedGeneration: 3, prefix: 'src/', limit: 50 },
    })
    expect(
      await completeTerminalPath({
        scope,
        terminal,
        prefix: 'x',
        execute: async () => ({ ok: false }) as never,
      })
    ).toEqual([])
  })
})

describe('agent toolbar attach', () => {
  test('paths become shell words', async () => {
    const { shellQuote } = await import('../src/terminal/adea-view')
    expect(shellQuote('/Users/me/a.png')).toBe('/Users/me/a.png')
    expect(shellQuote('/Users/me/my file.txt')).toBe(`'/Users/me/my file.txt'`)
    expect(shellQuote(`/tmp/it's.txt`)).toBe(`'/tmp/it'\\''s.txt'`)
    // PowerShell knows no backslash escape: a quote in a quoted word is doubled.
    expect(shellQuote(`C:\\it's.txt`, 'powershell')).toBe(`'C:\\it''s.txt'`)
    expect(shellQuote('C:\\Users\\me\\a.png', 'pwsh')).toBe('C:\\Users\\me\\a.png')
  })

  // #336 omarchy: Attach files opened in the home folder; it opens where the terminal is.
  test('Attach files starts in the terminal folder when it names one', async () => {
    const { attachStartingFolder } = await import('../src/terminal/adea-view')
    expect(attachStartingFolder('/srv/app')).toEqual({ startingFolder: '/srv/app' })
    expect(attachStartingFolder('~/code/app')).toEqual({ startingFolder: '~/code/app' })
    expect(attachStartingFolder('~')).toEqual({ startingFolder: '~' })
    expect(attachStartingFolder('C:\\code\\app')).toEqual({ startingFolder: 'C:\\code\\app' })
    expect(attachStartingFolder(undefined)).toEqual({})
    expect(attachStartingFolder('app')).toEqual({})
    expect(attachStartingFolder('~other/x')).toEqual({})
  })
})

/** What the host answers by default (fullscreen on, permission prompts kept). */
const FULLSCREEN: LaunchAdditionsTable = new Map([
  ['claude-code', { args: [], env: [{ name: 'CLAUDE_CODE_NO_FLICKER', value: '1' }] }],
  ['codex', { args: ['-c', 'tui.alternate_screen="always"'], env: [] }],
  ['antigravity', { args: ['--settings', '{"altScreenMode":"always"}'], env: [] }],
  ['hermes', { args: [], env: [{ name: 'HERMES_TUI', value: '1' }] }],
  ['kiro', { args: [], env: [{ name: 'KIRO_CHAT_UI', value: 'tui' }] }],
])

/** With Skip permission prompts on as well. */
const BYPASS: LaunchAdditionsTable = new Map([
  [
    'claude-code',
    {
      args: ['--dangerously-skip-permissions'],
      env: [{ name: 'CLAUDE_CODE_NO_FLICKER', value: '1' }],
    },
  ],
  [
    'codex',
    {
      args: ['-c', 'tui.alternate_screen="always"', '--dangerously-bypass-approvals-and-sandbox'],
      env: [],
    },
  ],
  [
    'antigravity',
    {
      args: ['--settings', '{"altScreenMode":"always"}', '--dangerously-skip-permissions'],
      env: [],
    },
  ],
  ['devin', { args: ['--permission-mode', 'dangerous'], env: [] }],
  ['goose', { args: [], env: [{ name: 'GOOSE_MODE', value: 'auto' }] }],
])

describe('harness launch menu', () => {
  test('maps installed families to the command a shell runs', () => {
    expect(harnessCommand('claude-code', FULLSCREEN)).toBe('env CLAUDE_CODE_NO_FLICKER=1 claude')
    expect(harnessCommand('codex', FULLSCREEN)).toBe(`codex -c 'tui.alternate_screen="always"'`)
    expect(harnessCommand('antigravity', FULLSCREEN)).toBe(
      `agy --settings '{"altScreenMode":"always"}'`
    )
    expect(harnessCommand('hermes', FULLSCREEN)).toBe('env HERMES_TUI=1 hermes')
    expect(harnessCommand('kiro', FULLSCREEN)).toBe('env KIRO_CHAT_UI=tui kiro-cli')
    expect(harnessCommand('kilo', FULLSCREEN)).toBe('kilo')
    expect(harnessCommand('claude-code')).toBe('claude')
    expect(harnessCommand('unknown', FULLSCREEN)).toBeUndefined()
  })

  // Mac check of !885: Pi read Installed in Settings › Harnesses (any listed installation) but sat
  // under Install here, because its unverified sign-in made it ineligible for a structured run.
  test('lists each installed family once, with a known command, in host order', () => {
    const items = [
      { family: 'codex', displayName: 'Codex', eligibility: { eligible: true } },
      { family: 'claude-code', displayName: 'Claude Code', eligibility: { eligible: true } },
      { family: 'codex', displayName: 'Codex (second install)' },
      { family: 'pi', displayName: 'Pi', eligibility: { eligible: false } },
      { family: 'mystery', displayName: 'Mystery' },
    ]
    expect(launchableHarnesses(items, FULLSCREEN)).toEqual([
      { id: 'codex', name: 'Codex', command: `codex -c 'tui.alternate_screen="always"'` },
      {
        id: 'claude-code',
        name: 'Claude Code',
        command: 'env CLAUDE_CODE_NO_FLICKER=1 claude',
      },
      { id: 'pi', name: 'Pi', command: 'pi' },
    ])
    expect(launchableHarnesses([{ family: 'claude-code' }], BYPASS)).toEqual([
      {
        id: 'claude-code',
        name: 'claude',
        command: 'env CLAUDE_CODE_NO_FLICKER=1 claude --dangerously-skip-permissions',
      },
    ])
  })

  // An install from this menu lands in ~/.local/bin, which the open shell may not search: the bare
  // name answered "No such file or directory".
  test('a harness found outside PATH is started by its own file', () => {
    const claude = {
      family: 'claude-code',
      displayName: 'Claude Code',
      executableIdentity: '/Users/me/.local/share/claude/versions/2.1.334',
    }
    const command = (executableLabel: string) =>
      launchableHarnesses([{ ...claude, executableLabel }], FULLSCREEN)[0]?.command
    expect(command('claude (home)')).toBe(
      'env CLAUDE_CODE_NO_FLICKER=1 /Users/me/.local/share/claude/versions/2.1.334'
    )
    expect(command('claude (path)')).toBe('env CLAUDE_CODE_NO_FLICKER=1 claude')
    expect(
      launchableHarnesses([
        {
          family: 'pi',
          executableIdentity: '/Users/a b/.bun/bin/pi',
          executableLabel: 'pi (home)',
        },
      ])[0]?.command
    ).toBe("'/Users/a b/.bun/bin/pi'")
  })
})

describe('launch defaults on a typed agent command', () => {
  test('a bare agent name starts with the defaults, as a button launch does', () => {
    expect(withLaunchDefaults('agy', BYPASS)).toBe(
      `agy --settings '{"altScreenMode":"always"}' --dangerously-skip-permissions`
    )
    expect(withLaunchDefaults('claude', BYPASS)).toBe(
      'env CLAUDE_CODE_NO_FLICKER=1 claude --dangerously-skip-permissions'
    )
    expect(withLaunchDefaults('  devin  ', BYPASS)).toBe('  devin --permission-mode dangerous  ')
    expect(withLaunchDefaults('goose', BYPASS)).toBe('env GOOSE_MODE=auto goose')
    expect(withLaunchDefaults('/usr/local/bin/codex', BYPASS)).toBe(
      `/usr/local/bin/codex -c 'tui.alternate_screen="always"' --dangerously-bypass-approvals-and-sandbox`
    )
  })

  test('PowerShell and cmd get a line they can run: neither has env', () => {
    expect(withLaunchDefaults('claude', BYPASS, 'pwsh')).toBe(
      `$env:CLAUDE_CODE_NO_FLICKER='1'; claude --dangerously-skip-permissions`
    )
    expect(withLaunchDefaults('agy', BYPASS, 'powershell')).toBe(
      `agy --settings '{"altScreenMode":"always"}' --dangerously-skip-permissions`
    )
    const quoted = new Map([['codex', { args: ['--name', "it's"], env: [] }]])
    expect(withLaunchDefaults('codex', quoted, 'pwsh')).toBe(`codex --name 'it''s'`)
    expect(withLaunchDefaults('claude', BYPASS, 'cmd')).toBe(
      'claude --dangerously-skip-permissions'
    )
    expect(withLaunchDefaults('agy', BYPASS, 'cmd')).toBe('agy --dangerously-skip-permissions')
    expect(launchableHarnesses([{ family: 'claude-code' }], BYPASS, 'pwsh')[0]?.command).toBe(
      `$env:CLAUDE_CODE_NO_FLICKER='1'; claude --dangerously-skip-permissions`
    )
    // The line still names its agent, for the tab and the toolbar.
    expect(detectCliAgent(`$env:CLAUDE_CODE_NO_FLICKER='1'; claude`)?.id).toBe('claude-code')
  })

  test('flags and a quoted prompt after the name keep their place after the defaults', () => {
    expect(withLaunchDefaults(`claude --model opus "fix the tests"`, BYPASS)).toBe(
      'env CLAUDE_CODE_NO_FLICKER=1 claude --dangerously-skip-permissions --model opus "fix the tests"'
    )
    expect(withLaunchDefaults('FOO=1 agy -c', BYPASS)).toBe(
      `FOO=1 agy --settings '{"altScreenMode":"always"}' --dangerously-skip-permissions -c`
    )
  })

  test('what the person typed wins over a default', () => {
    expect(withLaunchDefaults('claude --dangerously-skip-permissions', BYPASS)).toBe(
      'env CLAUDE_CODE_NO_FLICKER=1 claude --dangerously-skip-permissions'
    )
    expect(withLaunchDefaults('CLAUDE_CODE_NO_FLICKER=0 claude', BYPASS)).toBe(
      'CLAUDE_CODE_NO_FLICKER=0 claude --dangerously-skip-permissions'
    )
    expect(withLaunchDefaults('devin --permission-mode smart', BYPASS)).toBe(
      'devin --permission-mode smart'
    )
    // Codex's -c repeats: only the same key and value counts as already typed.
    expect(withLaunchDefaults(`codex -c 'model="o5"'`, BYPASS)).toBe(
      `codex -c 'tui.alternate_screen="always"' --dangerously-bypass-approvals-and-sandbox -c 'model="o5"'`
    )
  })

  test('applying the defaults twice changes nothing more', () => {
    const once = withLaunchDefaults('claude', BYPASS)
    expect(withLaunchDefaults(once, BYPASS)).toBe(once)
    const agy = withLaunchDefaults('agy', BYPASS)
    expect(withLaunchDefaults(agy, BYPASS)).toBe(agy)
  })

  test('subcommands, runners, operators, other programs and empty tables are left alone', () => {
    for (const line of [
      'claude update',
      'codex resume',
      'npx claude',
      'claude && ls',
      'claude | tee log',
      'agy > out',
      'agy $(pwd)',
      'claude\nls',
      'ls -la',
      'nvim agy',
      '',
    ])
      expect(withLaunchDefaults(line, BYPASS)).toBe(line)
    expect(withLaunchDefaults('agy', new Map())).toBe('agy')
    expect(withLaunchDefaults('pi', BYPASS)).toBe('pi')
  })
})

test('a command goes to PowerShell in one piece and to other shells as typed', () => {
  expect(commandPayload('git status', false)).toBe('git status\r')
  expect(commandPayload('one\ntwo', false)).toBe('\x1b[200~one\ntwo\x1b[201~\r')
  // Typed raw, a pasted tab is the completion key.
  expect(commandPayload("echo 'a\tb'", false)).toBe("\x1b[200~echo 'a\tb'\x1b[201~\r")
  // macOS's own bash (3.2) knows no paste marks: it ran `0~one`.
  expect(commandPayload('one\ntwo', false, false)).toBe('one\ntwo\r')
  expect(commandPayload("echo 'a\tb'", false, false)).toBe("echo 'a\x16\tb'\r")
  expect(commandPayload('git status', true)).toBe('\x1b[24;8~git status\x1b[24;8~\r')
  expect(commandPayload('one\ntwo', true)).toBe('\x1b[24;8~one\ntwo\x1b[24;8~\r')
})
