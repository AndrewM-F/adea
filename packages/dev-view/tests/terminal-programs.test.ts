// Dec 11: every TUI run in ADEA shows as that app (tile and name) on its session tab and pane
// title, found through wrappers and package runners on the command line, and through the process
// in the terminal's foreground where the command line cannot say (an alias, `git commit`'s editor).
import { describe, expect, test } from 'bun:test'

import appGlyphs from '../src/app-icons/app-glyphs.json'
import glyphPaths from '../src/app-icons/glyph-paths.json'
import subset from '../src/app-icons/thesvg-subset.json'
import { appGlyphTile, thesvgColorIcon } from '../src/harness-mark-more'
import {
  SQUIRCLE_PATH,
  colorTileUrl,
  glyphTileUrl,
  harnessTileUrl,
  logoNeedsTile,
} from '../src/harness-tile'
import { cliAgentOfProcess, runningCliAgent } from '../src/terminal/agents'
import { parseShellEvent } from '../src/terminal/command-blocks'
import { detectTerminalProgram, programByName, terminalProgram } from '../src/terminal/programs'

const id = (line: string) => detectTerminalProgram(line)?.id
const decoded = (url: string) => decodeURIComponent(url.split(',')[1]!)

describe('detectTerminalProgram', () => {
  test.each([
    ['lazygit', 'lazygit'],
    ['gitui', 'gitui'],
    ['tig log', 'tig'],
    ['yazi ~/Downloads', 'yazi'],
    ['ranger', 'ranger'],
    ['nnn -de', 'nnn'],
    ['lf', 'lf'],
    ['btop', 'btop'],
    ['btm', 'bottom'],
    ['k9s --context prod', 'k9s'],
    ['lazydocker', 'lazydocker'],
    ['nvim src/main.ts', 'neovim'],
    ['hx .', 'helix'],
    ['emacs -nw notes.org', 'emacs'],
    ['kak file', 'kakoune'],
    ['micro README.md', 'micro'],
    ['pgcli postgres://localhost/app', 'postgresql'],
    ['harlequin db.duckdb', 'harlequin'],
    ['posting', 'posting'],
    ['spotify_player', 'spotify'],
    ['neomutt', 'mutt'],
    ['newsboat', 'newsboat'],
    ['impala', 'impala'],
    ['vd data.csv', 'visidata'],
    ['ollama run llama3', 'ollama'],
    ['gh dash', 'github'],
  ])('%s is %s', (line, expected) => {
    expect(id(line)).toBe(expected)
  })

  test('names a TUI through wrappers and their own flags', () => {
    expect(id('sudo -u root btop')).toBe('btop')
    expect(id('env TERM=xterm-256color -u LANG lazygit')).toBe('lazygit')
    expect(id('DEBUG=1 nice -n 10 htop')).toBe('htop')
    expect(id('timeout 5m btop')).toBe('btop')
    expect(id('watch -n 1 lazydocker')).toBe('lazydocker')
    expect(id('command nvim')).toBe('neovim')
    expect(id('exec yazi')).toBe('yazi')
  })

  test('names a TUI a package runner or tool manager starts', () => {
    expect(id('npx -y lazygit')).toBe('lazygit')
    expect(id('bunx posting@latest')).toBe('posting')
    expect(id('uvx harlequin')).toBe('harlequin')
    expect(id('uvx --from harlequin-postgres harlequin')).toBe('harlequin')
    expect(id('uv run --with rich posting')).toBe('posting')
    expect(id('uv tool run visidata')).toBe('visidata')
    expect(id('pipx run visidata')).toBe('visidata')
    expect(id('pnpm dlx lazygit')).toBe('lazygit')
    expect(id('npm exec -- yazi')).toBe('yazi')
    expect(id('mise exec node@22 -- nvim')).toBe('neovim')
    expect(id('nix run nixpkgs#btop')).toBe('btop')
    expect(id('nix shell nixpkgs#gitui -c gitui')).toBe('gitui')
    expect(id('direnv exec . k9s')).toBe('k9s')
    expect(id('python -m visidata data.csv')).toBe('visidata')
    expect(id('python3 -m http.server')).toBe('python')
  })

  test('reads versions, paths and Windows suffixes off the program', () => {
    expect(id('/opt/homebrew/bin/lazygit')).toBe('lazygit')
    expect(id('C:\\tools\\btop.exe')).toBe('btop')
    expect(id('./node_modules/.bin/vite')).toBe('vite')
  })

  test('a runner whose program it does not know shows as itself', () => {
    expect(id('deno run main.ts')).toBe('deno')
    expect(id('uv run app.py')).toBe('uv')
    expect(id('uv tool install posting')).toBe('uv')
  })

  test('agents keep their agent ids', () => {
    expect(id('claude')).toBe('claude-code')
    expect(id('npx @openai/codex')).toBe('codex')
  })

  // Dec 11: `sbx` (Docker Sandboxes, which ADEA's sandbox panes run) and many more apps had no tile.
  test.each([
    ['sbx ls', 'docker', 'Docker Sandboxes'],
    ['sbx run claude', 'docker', 'Docker Sandboxes'],
    ['sbx exec -it adea-1 tmux new-session -A', 'docker', 'Docker Sandboxes'],
    ['docker sandbox run claude', 'docker', 'Docker Sandboxes'],
    ['docker buildx build .', 'docker', 'Docker Buildx'],
    ['minikube start', 'kubernetes', 'minikube'],
    ['stern api', 'kubernetes', 'stern'],
    ['oc get pods', 'openshift', 'OpenShift'],
    ['colima start', 'lima', 'Colima'],
    ['next dev', 'nextjs', 'Next.js'],
    ['vitest --watch', 'vitest', 'Vitest'],
    ['bunx playwright test', 'playwright', 'Playwright'],
    ['npx @biomejs/biome check', 'biome', 'Biome'],
    ['tsc -w', 'typescript', 'TypeScript'],
    ['cargo tauri dev', 'tauri', 'Tauri'],
    ['php artisan serve', 'laravel', 'Laravel'],
    ['python manage.py runserver', 'django', 'Django'],
    ['pytest -x', 'pytest', 'pytest'],
    ['mvn package', 'maven', 'Maven'],
    ['rg TODO', 'ripgrep', 'ripgrep'],
    ['hyperfine "bun test"', 'benchmark', 'hyperfine'],
    ['mprocs', 'process-runner', 'mprocs'],
    ['just dev', 'just', 'just'],
    ['tail -f server.log', 'journal', 'tail'],
    ['ping 1.1.1.1', 'gping', 'ping'],
    ['dig adea.dev', 'dns', 'dig'],
    ['wget https://example.com/x.tgz', 'download', 'Wget'],
    ['nvidia-smi -l 1', 'nvtop', 'nvidia-smi'],
    ['systemctl status sshd', 'systemd', 'systemctl'],
    ['wg-quick up wg0', 'wireguard', 'WireGuard'],
    ['qemu-system-x86_64 -m 4G', 'qemu', 'QEMU'],
    ['gpg --decrypt x.gpg', 'gnupg', 'GnuPG'],
    ['flatpak update', 'flatpak', 'Flatpak'],
    ['valkey-cli', 'valkey', 'Valkey'],
    ['kcat -b localhost:9092 -C -t events', 'kafka', 'kcat'],
    ['typst watch doc.typ', 'typst', 'Typst'],
    ['ghostty', 'ghostty', 'Ghostty'],
    ['ollama run llama3', 'ollama', 'Ollama'],
  ])('%s is %s', (line, expected, name) => {
    const program = detectTerminalProgram(line)
    expect(program?.id).toBe(expected)
    expect(program?.name).toBe(name)
  })

  test('names a program through secret and proxy runners', () => {
    expect(id('op run --env-file .env -- bun dev')).toBe('bun')
    expect(id('doppler run -- vite')).toBe('vite')
    expect(id('aws-vault exec prod -- terraform plan')).toBe('terraform')
    expect(id('torsocks lynx https://example.com')).toBe('web-browser')
    expect(id('proxychains4 -q nmap -sT host')).toBe('network-scan')
  })

  test('an unknown command names nothing', () => {
    expect(detectTerminalProgram('./my-script --flag')).toBeUndefined()
    expect(detectTerminalProgram('')).toBeUndefined()
    expect(detectTerminalProgram(undefined)).toBeUndefined()
  })
})

describe('terminalProgram', () => {
  test('the foreground names what an alias or script runs', () => {
    expect(terminalProgram({ command: 'lg', foreground: 'lazygit' })?.id).toBe('lazygit')
    expect(terminalProgram({ command: 'dev-tools', foreground: 'btop' })?.id).toBe('btop')
    expect(terminalProgram({ foreground: 'yazi' })?.id).toBe('yazi')
  })

  test('the editor a command opens wins over the command', () => {
    expect(terminalProgram({ command: 'git commit', foreground: 'nvim' })?.id).toBe('neovim')
  })

  test('a host process in front leaves the command line to say', () => {
    expect(terminalProgram({ command: 'npx lazygit', foreground: 'node' })?.id).toBe('lazygit')
    expect(terminalProgram({ command: 'uv run posting', foreground: 'python3.12' })?.id).toBe(
      'posting'
    )
    expect(terminalProgram({ command: './run.sh', foreground: 'bash' })).toBeUndefined()
  })

  test('a Sandbox pane shows the guest program, and Docker Sandboxes at its prompt', () => {
    expect(terminalProgram({ command: 'nvim app.ts', foreground: 'sbx' })?.id).toBe('neovim')
    expect(terminalProgram({ foreground: 'sbx' })?.name).toBe('Docker Sandboxes')
    expect(terminalProgram({ command: 'sbx ls', foreground: 'sbx' })?.name).toBe('Docker Sandboxes')
  })

  test('an agent the command line names stays named', () => {
    expect(terminalProgram({ command: 'claude', foreground: 'git' })?.id).toBe('claude-code')
  })

  test('an unknown foreground leaves the command line to say', () => {
    expect(terminalProgram({ command: 'htop', foreground: '2.1.334' })?.id).toBe('htop')
  })

  // Dec 12: "Both Kiro-cli and Devin agent sessions are not recognized. They are still displayed as
  // terminal sessions." Started from an alias or a launcher, only the foreground process says so:
  // `kiro-cli` runs its chat as `kiro-cli-chat`, Devin's `~/.local/bin/devin` links to
  // `…/devin/cli/_versions/<version>/bin/devin`.
  test('an agent in the foreground names it where the command line does not', () => {
    expect(terminalProgram({ command: 'k', foreground: 'kiro-cli-chat' })?.id).toBe('kiro')
    expect(terminalProgram({ command: 'kiro-cli', foreground: 'kiro-cli-chat' })?.id).toBe('kiro')
    expect(terminalProgram({ command: 'dv', foreground: 'devin' })?.id).toBe('devin')
    expect(terminalProgram({ foreground: 'devin' })?.id).toBe('devin')
    expect(
      detectTerminalProgram('/home/me/.local/share/devin/cli/_versions/2026.3.5-1/bin/devin')?.id
    ).toBe('devin')
  })
})

const running = (command: string) => ({ state: 'running', command })

describe('runningCliAgent', () => {
  test('the foreground names the agent a command line hides', () => {
    expect(
      runningCliAgent({ block: running('k'), shellReports: true, foreground: 'kiro-cli-chat' })
        ?.name
    ).toBe('Kiro')
    expect(
      runningCliAgent({ block: running('dv'), shellReports: true, foreground: 'devin' })?.id
    ).toBe('devin')
    // A shell that reports nothing: the foreground alone.
    expect(
      runningCliAgent({ block: undefined, shellReports: false, foreground: 'devin' })?.id
    ).toBe('devin')
    // Dec 13: "the pane header is updated correctly and doesn't say Terminal, but the terminal
    // toolbar bottom-left button still shows the terminal logo instead of the Kiro logo." The
    // header read the foreground in any shell state, the toolbar only while a block ran. A shell
    // that never reported the command's start (or a pane attached mid-run) has the agent in front
    // all the same, so the toolbar names it as the header does.
    expect(
      runningCliAgent({
        block: { state: 'prompt' },
        shellReports: true,
        foreground: 'kiro-cli-chat',
      })?.id
    ).toBe('kiro')
    expect(runningCliAgent({ block: undefined, shellReports: true, foreground: 'devin' })?.id).toBe(
      'devin'
    )
    expect(
      runningCliAgent({
        block: { state: 'prompt' },
        shellReports: true,
        program: { id: 'claude-code', name: 'Claude Code' },
        foreground: 'kiro-cli-chat',
      })?.id
    ).toBe('kiro')
    // A process in front that is no agent names nothing.
    expect(
      runningCliAgent({ block: { state: 'prompt' }, shellReports: true, foreground: 'vim' })
    ).toBeUndefined()
    expect(cliAgentOfProcess('/opt/homebrew/bin/kiro-cli')?.id).toBe('kiro')
    expect(cliAgentOfProcess('zsh')).toBeUndefined()
  })
})

describe('app icons', () => {
  const catalog = (subset as { catalog: Record<string, unknown> }).catalog
  const glyphs = appGlyphs as Record<string, { glyph: string; color: string }>

  test('every app id the detector names has a logo or a glyph tile', async () => {
    const source = Bun.file(new URL('../src/terminal/programs.ts', import.meta.url))
    const ids = new Set(
      [...(await source.text()).matchAll(/app\('([^']+)'/g)].map((match) => match[1]!)
    )
    const missing = [...ids].filter((appId) => !catalog[appId] && !glyphs[appId])
    // Agents and runtimes the inline marks or the harness catalog already draw.
    expect(missing.filter((appId) => !['aider', 'pi'].includes(appId))).toEqual([])
  })

  test('every glyph tile has its glyph shapes and a colour', () => {
    for (const [appId, spec] of Object.entries(glyphs)) {
      expect(Object.hasOwn(glyphPaths, spec.glyph)).toBe(true)
      expect(spec.color).toMatch(/^#[0-9a-f]{6}$/)
      expect(appGlyphTile(appId)?.nodes.length).toBeGreaterThan(0)
    }
    expect(appGlyphTile('no-such-app')).toBeUndefined()
    expect(appGlyphTile('constructor')).toBeUndefined()
    expect(thesvgColorIcon('constructor', 'dark')).toBeUndefined()
  })

  test('tiles are squircles with transparent corners', () => {
    expect(SQUIRCLE_PATH.startsWith('M24.00 12.00')).toBe(true)
    const glyph = decoded(glyphTileUrl('lazygit', appGlyphTile('lazygit')!))
    expect(glyph).toContain(`<path d="${SQUIRCLE_PATH}" fill="#f05133"/>`)
    expect(glyph).not.toContain('<rect width="24" height="24"')
    expect(glyph).toContain('stroke-linecap="round"')
    const color = decoded(colorTileUrl('neovim', thesvgColorIcon('neovim', 'dark')!, 'dark'))
    expect(color).toContain(`<path d="${SQUIRCLE_PATH}" fill="url(#t)"/>`)
    const shell = decoded(harnessTileUrl(undefined, undefined))
    expect(shell).toContain(SQUIRCLE_PATH)
  })

  test('a white-only logo keeps the dark surface in light mode, a dark-only one the light surface', () => {
    for (const appId of ['goose', 'mastra']) {
      const tile = decoded(colorTileUrl(appId, thesvgColorIcon(appId, 'light')!, 'light'))
      expect(tile).toContain('stop-color="#2c2c30"')
    }
    const curl = decoded(colorTileUrl('curl', thesvgColorIcon('curl', 'dark')!, 'dark'))
    expect(curl).toContain('stop-color="#ffffff"')
    expect(logoNeedsTile('goose', 'light')).toBe(true)
    expect(logoNeedsTile('goose', 'dark')).toBe(false)
    expect(logoNeedsTile('curl', 'dark')).toBe(true)
    expect(logoNeedsTile('neovim', 'light')).toBe(false)
  })

  test('a dark-glyph tile draws its glyph in its own colour', () => {
    const yazi = decodeURIComponent(glyphTileUrl('yazi', appGlyphTile('yazi')!).split(',')[1]!)
    expect(yazi).toContain('stroke="#1c1917"')
  })

  test('programByName ignores folders, case and versions', () => {
    expect(programByName('/usr/bin/BTOP')?.id).toBe('btop')
    expect(programByName('lazygit@0.44.1')?.id).toBe('lazygit')
    expect(programByName(undefined)).toBeUndefined()
  })
})

describe('foreground events', () => {
  test('the host F event carries a bare executable name, or none', () => {
    expect(parseShellEvent('F;lazygit')).toEqual({ kind: 'F', program: 'lazygit' })
    expect(parseShellEvent('F;')).toEqual({ kind: 'F', program: '' })
    expect(parseShellEvent('F;/bin/sh -c x')).toBeNull()
    expect(parseShellEvent('F;../evil')).toBeNull()
  })
})
