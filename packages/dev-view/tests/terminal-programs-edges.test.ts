// How program names are read out of command lines: paths, extensions, versions, registries, wrappers
// and runners, and which of the command line and the foreground process wins.
import { describe, expect, test } from 'bun:test'

import { detectTerminalProgram, programByName, terminalProgram } from '../src/terminal/programs'

describe('terminal program parsing edge cases', () => {
  test.each([
    ['', undefined],
    ['alacritty', 'alacritty'],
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

  test('a long stream of different commands stays correct', () => {
    const lines: Array<{ line: string; id: string | undefined }> = []
    for (let index = 0; index < 700; index++) {
      lines.push({ line: `nvim src/file-${index}.ts --wait`, id: 'neovim' })
      lines.push({ line: `unknown-tool-${index} --flag`, id: undefined })
      lines.push({ line: `lazygit@0.${index}`, id: 'lazygit' })
    }
    for (const { line, id } of lines) expect(detectTerminalProgram(line)?.id).toBe(id)
    // The first ones still resolve the same after many others.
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
