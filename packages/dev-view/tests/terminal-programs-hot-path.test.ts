// The program catalog is read on every terminal pane update: its normalization, resolution and
// command-line cache must keep matching exact without regex, split or case-folding work per word.
import { describe, expect, spyOn, test } from 'bun:test'

import { detectTerminalProgram, programByName, terminalProgram } from '../src/terminal/programs'

const PROGRAM_NAMES = [
  'alacritty',
  'apt',
  'bat',
  'black',
  'btop',
  'bun',
  'cargo',
  'cava',
  'clang++',
  'cmake',
  'curl',
  'deno',
  'dig',
  'docker',
  'emacs',
  'fd',
  'ffmpeg',
  'fzf',
  'gcc',
  'gh',
  'gimp',
  'git',
  'gitui',
  'go',
  'gpg',
  'gradle',
  'hx',
  'htop',
  'hyperfine',
  'jq',
  'just',
  'k9s',
  'kubectl',
  'lazydocker',
  'lazygit',
  'lf',
  'make',
  'mpv',
  'mtr',
  'mvn',
  'nano',
  'nc',
  'neomutt',
  'ng',
  'nginx',
  'nix',
  'node',
  'npm',
  'nvim',
  'nvtop',
  'ollama',
  'op',
  'pacman',
  'pgcli',
  'php',
  'ping',
  'pnpm',
  'posting',
  'psql',
  'pytest',
  'python3',
  'ranger',
  'rg',
  'rsync',
  'scala',
  'scp',
  'sqlite3',
  'ssh',
  'strace',
  'sudo',
  'tail',
  'terraform',
  'tig',
  'tmux',
  'top',
  'tree',
  'typst',
  'uv',
  'valgrind',
  'vim',
  'vite',
  'vitest',
  'wget',
  'yazi',
  'yarn',
  'yq',
  'zellij',
] as const

function lowercaseNames(): string[] {
  const names: string[] = []
  for (const name of PROGRAM_NAMES) {
    names.push(
      name,
      `/usr/bin/${name}`,
      `/opt/homebrew/bin/${name}`,
      `C:\\tools\\${name}.exe`,
      `${name}.sh`,
      `${name}@1.2.3`,
      `${name}==2.0`,
      `${name}#ignored`,
      `npm:${name}`,
      `pypi:${name}`
    )
  }
  names.push(
    'python3.12',
    'node22',
    'ruby3.2.1',
    'php8',
    'lua5.4',
    'perl5',
    'pypy3',
    'python3.12.exe',
    '@biomejs/biome',
    'gh-dash',
    'qemu-system-x86_64'
  )
  return names
}

const SHELL_LINES = [
  'lazygit',
  'nvim src/app.ts',
  'nvim src/app.ts --wait',
  'btop --utf-force',
  'sudo -u root btop',
  'env TERM=xterm-256color -u LANG lazygit',
  'FOO=1 BAR=2 timeout 5m htop',
  'timeout 5m btop',
  'watch -n 1 lazydocker',
  'taskset -c 1 btop',
  'npx -y lazygit',
  'npx @biomejs/biome check',
  'npx @openai/codex',
  'bunx posting@latest',
  'uvx --from harlequin-postgres harlequin',
  'uv run --with rich posting',
  'uv tool run visidata',
  'mise exec node@22 -- nvim',
  'nix run nixpkgs#btop',
  'nix shell nixpkgs#gitui -c gitui',
  'direnv exec . k9s',
  'python -m visidata data.csv',
  'python3 -m http.server',
  'docker sandbox run claude',
  'docker buildx build .',
  'docker compose up',
  'gh dash',
  'gh copilot suggest',
  'git butler status',
  'cargo tauri dev',
  'php artisan serve',
  'python manage.py runserver',
  'claude',
  'devin',
  'unknown-tool --flag',
  'C:\\tools\\btop.exe',
  '/opt/homebrew/bin/lazygit',
  'lazygit@0.44',
  'posting==2.0',
  'npm:lazygit',
  'pypi:black',
  'nixpkgs#btop',
  'qemu-system-x86_64 -m 4G',
  's-tui',
  'valkey-cli',
  'flatpak update',
  'typst watch doc.typ',
  'ghostty',
  'op run --env-file .env -- bun dev',
  'aws-vault exec prod -- terraform plan',
  'torsocks lynx https://example.com',
  'proxychains4 -q nmap -sT host',
  'bash -lc ./run.sh',
  'node ./script.js',
] as const

function programKey(program: ReturnType<typeof detectTerminalProgram>): string | undefined {
  return program ? `${program.id}:${program.name}` : undefined
}

const WATCHED_STRING_METHODS = ['split', 'replace', 'toLowerCase', 'slice'] as const

function restoreSpies(spies: readonly { mockRestore(): void }[]): void {
  for (const spy of spies) spy.mockRestore()
}

describe('terminal program hot path', () => {
  test('normalization of lowercase names and paths uses no regex, split or case folding', () => {
    const fixture = lowercaseNames()
    const expected = fixture.slice(0, 20).map((name) => programByName(name)?.id)
    const splitSpy = spyOn(String.prototype, 'split')
    const replaceSpy = spyOn(String.prototype, 'replace')
    const lowerSpy = spyOn(String.prototype, 'toLowerCase')
    const testSpy = spyOn(RegExp.prototype, 'test')
    const execSpy = spyOn(RegExp.prototype, 'exec')
    const sliceSpy = spyOn(String.prototype, 'slice')
    const spies = [splitSpy, replaceSpy, lowerSpy, testSpy, execSpy, sliceSpy]
    let results: Array<ReturnType<typeof programByName>> = []
    let sliceCalls = 0
    try {
      results = fixture.map((name) => programByName(name))
      sliceCalls = sliceSpy.mock.calls.length
    } finally {
      restoreSpies(spies)
    }
    expect(results.slice(0, 20).map((program) => program?.id)).toEqual(expected)
    expect(results[0]?.id).toBe('alacritty')
    expect(splitSpy.mock.calls.length).toBe(0)
    expect(replaceSpy.mock.calls.length).toBe(0)
    expect(lowerSpy.mock.calls.length).toBe(0)
    expect(testSpy.mock.calls.length).toBe(0)
    expect(execSpy.mock.calls.length).toBe(0)
    expect(sliceCalls).toBeLessThanOrEqual(fixture.length * 2)
  })

  test('warm repeated command and foreground lookups touch no string or regex parsing', () => {
    const lines = [...SHELL_LINES]
    const pairs = lines.map((command, index) => ({
      command,
      foreground: index % 3 === 0 ? 'node' : index % 3 === 1 ? 'btop' : 'lazygit',
    }))
    for (const line of lines) detectTerminalProgram(line)
    for (const pair of pairs) terminalProgram(pair)
    const expectedLines = lines.map((line) => programKey(detectTerminalProgram(line)))
    const expectedPairs = pairs.map((pair) => programKey(terminalProgram(pair)))

    const spies = WATCHED_STRING_METHODS.map((method) => spyOn(String.prototype, method))
    let lineResults: Array<string | undefined> = []
    let pairResults: Array<string | undefined> = []
    let counts: number[] = []
    try {
      for (let round = 0; round < 10; round++) {
        lineResults = lines.map((line) => programKey(detectTerminalProgram(line)))
        pairResults = pairs.map((pair) => programKey(terminalProgram(pair)))
      }
      counts = spies.map((spy) => spy.mock.calls.length)
    } finally {
      restoreSpies(spies)
    }
    expect(lineResults).toEqual(expectedLines)
    expect(pairResults).toEqual(expectedPairs)
    expect(counts).toEqual([0, 0, 0, 0])
  })

  test('a changing stream beyond the cache bound stays correct and bounded', () => {
    const lines: Array<{ line: string; id: string | undefined }> = []
    for (let index = 0; index < 700; index++) {
      lines.push({ line: `nvim src/file-${index}.ts --wait`, id: 'neovim' })
      lines.push({ line: `unknown-tool-${index} --flag`, id: undefined })
      lines.push({ line: `lazygit@0.${index}`, id: 'lazygit' })
    }
    for (const { line, id } of lines) expect(detectTerminalProgram(line)?.id).toBe(id)
    // Earlier entries were evicted by the 512-entry bound; they still resolve identically.
    expect(detectTerminalProgram('nvim src/file-0.ts --wait')?.id).toBe('neovim')
    expect(detectTerminalProgram('unknown-tool-0 --flag')).toBeUndefined()
    expect(detectTerminalProgram('lazygit@0.0')?.id).toBe('lazygit')
    expect(
      terminalProgram({ command: 'nvim src/file-699.ts --wait', foreground: 'node' })?.id
    ).toBe('neovim')
    expect(terminalProgram({ command: 'claude', foreground: 'nvim' })?.id).toBe('claude-code')
    expect(terminalProgram({ command: 'unknown-tool-9', foreground: 'btop' })?.id).toBe('btop')
  })
})

describe('terminal program parsing edge cases', () => {
  test.each([
    ['', undefined],
    ['/', undefined],
    ['\\', undefined],
    ['a/', undefined],
    ['/usr/bin/btop', 'btop'],
    ['C:\\tools\\btop.EXE', 'btop'],
    ['btop.exe', 'btop'],
    ['btop.cmd', 'btop'],
    ['btop.bat', 'btop'],
    ['btop.ps1', 'btop'],
    ['btop.com', 'btop'],
    ['btop.sh', 'btop'],
    ['btop.py', 'btop'],
    ['btop.js', 'btop'],
    ['btop.mjs', 'btop'],
    ['btop.exe.exe', undefined],
    ['btop@0.44', 'btop'],
    ['btop==2.0', 'btop'],
    ['btop>=2.0', 'btop'],
    ['btop<=2.0', 'btop'],
    ['btop~=2.0', 'btop'],
    ['btop!=2.0', 'btop'],
    ['btop@1==2', 'btop'],
    ['npm:lazygit', 'lazygit'],
    ['pypi:black', 'python'],
    ['nixpkgs#btop', 'btop'],
    ['github:owner/repo#btop', 'btop'],
    ['python3.12', 'python'],
    ['python3.12.exe', 'python'],
    ['python3.12==1', 'python'],
    ['node22', 'node'],
    ['ruby3.2.1', 'ruby'],
    ['php8', 'php'],
    ['lua5.4', 'lua'],
    ['perl5', 'perl'],
    ['pythonic', undefined],
    ['btop\n', undefined],
    ['btop@1\n', 'btop'],
    ['@biomejs/biome', 'biome'],
    ['@charmland/crush@latest', undefined],
    ['spotify-player', 'spotify'],
    ['aider-chat', 'aider'],
    ['mlx-lm', 'llm'],
    ['constructor', undefined],
    ['__proto__', undefined],
  ])('programByName(%j) is %s', (line, expected) => {
    expect(programByName(line)?.id).toBe(expected)
  })

  test('inherited object property names are not mistaken for programs or subcommands', () => {
    expect(detectTerminalProgram('constructor')).toBeUndefined()
    expect(detectTerminalProgram('__proto__')).toBeUndefined()
    expect(detectTerminalProgram('gh constructor')?.id).toBe('github')
    expect(detectTerminalProgram('docker __proto__')?.id).toBe('docker')
    expect(detectTerminalProgram('docker constructor')?.id).toBe('docker')
    expect(detectTerminalProgram('uv constructor')?.id).toBe('uv')
  })

  test('wrapper environment assignments and module runners keep exact boundaries', () => {
    expect(detectTerminalProgram('FOO=1 _BAR=2 btop')?.id).toBe('btop')
    expect(detectTerminalProgram('sudo -u root -- btop')?.id).toBe('btop')
    expect(detectTerminalProgram('env TERM=xterm-256color btop')?.id).toBe('btop')
    expect(detectTerminalProgram('nice --adjustment 10 btop')?.id).toBe('btop')
    expect(detectTerminalProgram('timeout -k 5 1m btop')?.id).toBe('btop')
    expect(detectTerminalProgram('python -m visidata data.csv')?.id).toBe('visidata')
    expect(detectTerminalProgram('pypy3 -m visidata')?.id).toBe('visidata')
    expect(detectTerminalProgram('python -m unknown-module')?.id).toBe('python')
    expect(detectTerminalProgram('uv tool run visidata')?.id).toBe('visidata')
    expect(detectTerminalProgram('uv tool install posting')?.id).toBe('uv')
    expect(detectTerminalProgram('direnv exec . k9s')?.id).toBe('k9s')
    expect(detectTerminalProgram('docker compose up')?.id).toBe('docker')
    expect(detectTerminalProgram('docker compose up')?.name).toBe('Docker Compose')
    expect(detectTerminalProgram('gh dash')?.name).toBe('GitHub Dash')
    expect(detectTerminalProgram('gh copilot suggest')?.id).toBe('copilot')
  })

  test('foreground precedence, agent preservation and hosts are unchanged', () => {
    expect(terminalProgram({ command: 'lg', foreground: 'lazygit' })?.id).toBe('lazygit')
    expect(terminalProgram({ command: 'nvim', foreground: 'btop' })?.id).toBe('btop')
    expect(terminalProgram({ command: 'npx lazygit', foreground: 'node' })?.id).toBe('lazygit')
    expect(terminalProgram({ command: 'claude', foreground: 'nvim' })?.id).toBe('claude-code')
    expect(terminalProgram({ foreground: 'sbx' })?.name).toBe('Docker Sandboxes')
    expect(terminalProgram({ command: 'nvim app.ts', foreground: 'sbx' })?.id).toBe('neovim')
    expect(terminalProgram({ command: './run.sh', foreground: 'bash' })).toBeUndefined()
    expect(terminalProgram({ command: 'k', foreground: 'kiro-cli-chat' })?.id).toBe('kiro')
    expect(terminalProgram({ command: 'htop', foreground: '2.1.334' })?.id).toBe('htop')
  })
})
