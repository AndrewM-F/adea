// Windows session terminals (#323): which shell starts (pwsh, then Windows PowerShell, then
// cmd.exe from %ComSpec%, or the shell $SHELL names), the arguments it starts with, the PowerShell
// wrapper that reports the folder, and the Windows folder rules of the cwd tracking and path
// completion. Platform is injected, so all of this runs on Linux and macOS too; the last block runs
// the wrapper in a real PowerShell when one is installed.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, type Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { completePath } from '../shell/src/dev-runtime/terminal/path-completion'
import {
  createShellEventFilter,
  createShellIntegration,
  encodeShellState,
  integratedShell,
  isAbsoluteCwd,
  posixIntegratedShell,
  pwshLoader,
  worktreeRelativeCwd,
  wrapperFiles,
} from '../shell/src/dev-runtime/terminal/shell-integration'
import {
  detectShells,
  loginShellPath,
  nodeShellDetectionDeps,
  shellArgv,
  shellKindOf,
  type ShellDetectionDeps,
} from '../shell/src/dev-runtime/terminal/shells'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'adea-win-shell-'))
  roots.push(root)
  return root
}

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const POWERSHELL = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const CMD = 'C:\\WINDOWS\\system32\\cmd.exe'

/** A Windows 11 machine: Windows paths, case-insensitive files and environment names. */
function windows(
  installed: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
  overrides: Partial<ShellDetectionDeps> = {}
): ShellDetectionDeps {
  const files = new Set(installed.map((path) => path.toLowerCase()))
  return {
    platform: 'win32',
    accountShell: () => undefined,
    env: {
      Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\;relative\\bin',
      SystemRoot: 'C:\\WINDOWS',
      ComSpec: CMD,
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      ...env,
    },
    readEtcShells: () => {
      throw new Error('Windows has no /etc/shells')
    },
    isExecutable: (path) => files.has(path.toLowerCase()),
    realpath: (path) => path,
    ...overrides,
  }
}

describe('Windows shell detection', () => {
  test('prefers PowerShell 7, then Windows PowerShell, then cmd.exe, each once', () => {
    const shells = detectShells(windows([PWSH, POWERSHELL, CMD]))
    expect(shells.map((shell) => [shell.path, shell.kind, shell.label, shell.login])).toEqual([
      [PWSH, 'pwsh', 'pwsh', true],
      [POWERSHELL, 'pwsh', 'powershell', false],
      [CMD, 'cmd', 'cmd', false],
    ])
    expect(loginShellPath(windows([PWSH, POWERSHELL, CMD]))).toBe(PWSH)
  })

  test('finds pwsh on PATH (quoted folders too) before the install folder', () => {
    const scoop = 'D:\\scoop\\apps\\pwsh\\current\\pwsh.exe'
    const shells = detectShells(
      windows([scoop, PWSH, CMD], {
        Path: 'C:\\WINDOWS\\system32;"D:\\scoop\\apps\\pwsh\\current"',
      })
    )
    expect(shells.map((shell) => shell.path)).toEqual([scoop, PWSH, CMD])
    expect(shells[0]!.login).toBe(true)
    // Two shells with one name say where each lives.
    expect(shells.slice(0, 2).map((shell) => shell.label)).toEqual([
      'pwsh (D:\\scoop\\apps\\pwsh\\current)',
      'pwsh (C:\\Program Files\\PowerShell\\7)',
    ])
  })

  test('without PowerShell 7 Windows PowerShell starts; with neither, %ComSpec%', () => {
    expect(detectShells(windows([POWERSHELL, CMD]))[0]).toMatchObject({
      path: POWERSHELL,
      login: true,
    })
    const custom = 'E:\\Windows\\system32\\cmd.exe'
    const cmdOnly = detectShells(windows([custom], { ComSpec: custom, SystemRoot: 'E:\\Windows' }))
    expect(cmdOnly).toHaveLength(1)
    expect(cmdOnly[0]).toMatchObject({ path: custom, kind: 'cmd', login: true })
    expect(detectShells(windows([]))).toEqual([])
    expect(loginShellPath(windows([]))).toBeUndefined()
  })

  test('environment names are matched without case and the same file is listed once', () => {
    const shells = detectShells(
      windows([PWSH, CMD], {
        Path: undefined,
        PATH: 'c:\\program files\\powershell\\7',
        SystemRoot: undefined,
        SYSTEMROOT: 'C:\\WINDOWS',
      })
    )
    // PATH names pwsh in lower case; the install folder names the same file.
    expect(shells.map((shell) => shell.kind)).toEqual(['pwsh', 'cmd'])
  })

  test('the Store alias of pwsh is used even though it cannot be resolved', () => {
    const alias = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const shells = detectShells(
      windows(
        [alias, CMD],
        {},
        {
          realpath: (path) => {
            if (path === alias) throw new Error('UNKNOWN: unknown error, realpath')
            return path
          },
        }
      )
    )
    expect(shells[0]).toMatchObject({ path: alias, kind: 'pwsh', login: true })
  })

  test('a shell named by $SHELL is honoured first; a POSIX path from MSYS is not', () => {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe'
    const configured = detectShells(windows([PWSH, CMD, gitBash], { SHELL: gitBash }))
    expect(configured[0]).toMatchObject({ path: gitBash, kind: 'bash', login: true })
    expect(configured.filter((shell) => shell.login)).toHaveLength(1)
    // A bare name is looked up on PATH.
    expect(detectShells(windows([PWSH, CMD], { SHELL: 'cmd' }))[0]).toMatchObject({
      path: 'C:\\WINDOWS\\system32\\cmd.exe',
      login: true,
    })
    expect(detectShells(windows([PWSH, CMD], { SHELL: '/usr/bin/bash' }))[0]!.path).toBe(PWSH)
    expect(detectShells(windows([PWSH, CMD], { SHELL: 'C:\\missing\\nu.exe' }))[0]!.path).toBe(PWSH)
  })

  test('Windows shells start without -l; POSIX shells keep it', () => {
    expect(shellArgv({ path: PWSH, kind: 'pwsh' }, 'win32')).toEqual([PWSH, '-NoLogo'])
    expect(shellArgv({ path: POWERSHELL, kind: 'pwsh' }, 'win32')).toEqual([POWERSHELL, '-NoLogo'])
    expect(shellArgv({ path: CMD, kind: 'cmd' }, 'win32')).toEqual([CMD])
    expect(shellArgv({ path: '/bin/zsh', kind: 'zsh' }, 'darwin')).toEqual(['/bin/zsh', '-l'])
    expect(shellArgv({ path: '/bin/zsh', kind: 'zsh' }, undefined)).toEqual(['/bin/zsh', '-l'])
  })

  test('kinds read Windows paths', () => {
    expect(shellKindOf(CMD)).toBe('cmd')
    expect(shellKindOf(POWERSHELL)).toBe('pwsh')
    expect(shellKindOf('C:/Program Files/PowerShell/7/pwsh.exe')).toBe('pwsh')
    expect(shellKindOf('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('bash')
  })

  test('the production deps never read /etc/shells on Windows', () => {
    expect(nodeShellDetectionDeps({}, 'win32').readEtcShells()).toBeUndefined()
    expect(nodeShellDetectionDeps({}, 'win32').platform).toBe('win32')
  })
})

describe('PowerShell wrapper', () => {
  test('pwsh is wrapped; cmd.exe degrades to a plain shell', () => {
    expect(integratedShell('pwsh')).toBe(true)
    expect(integratedShell('cmd')).toBe(false)
    // A harness command line is POSIX syntax, so it is never typed at a PowerShell prompt.
    expect(posixIntegratedShell('pwsh')).toBe(false)
    expect(posixIntegratedShell('zsh')).toBe(true)
    const integration = createShellIntegration(tempRoot(), { platform: 'win32' })
    expect(
      integration.launch({ terminalId: 'a', shellPath: CMD, kind: 'cmd', promptMode: 'adea' })
    ).toBeNull()
  })

  test('PowerShell starts after its profile and loads the wrapper without changing the policy', () => {
    const root = tempRoot()
    const integration = createShellIntegration(root, { platform: 'win32' })
    const terminalId = '11111111-2222-4333-8444-555555555555'
    const launch = integration.launch({
      terminalId,
      shellPath: PWSH,
      kind: 'pwsh',
      promptMode: 'adea',
    })!
    expect(launch.argv.slice(0, 4)).toEqual([PWSH, '-NoLogo', '-NoExit', '-Command'])
    expect(launch.argv).toHaveLength(5)
    expect(launch.argv.join(' ')).not.toContain('-ExecutionPolicy')
    expect(launch.argv.join(' ')).not.toContain('-NoProfile')
    const script = /ReadAllText\('(.*)'\)\)\)$/.exec(launch.argv[4]!)?.[1]
    expect(script).toBeDefined()
    expect(readFileSync(script!, 'utf8')).toContain('6973')
    expect(launch.env.ADEA_PROMPT_MODE).toBe('adea')
    expect(readFileSync(launch.env.ADEA_SHELL_KEY_FILE!, 'utf8').trim()).toBe(
      integration.keyFor(terminalId)
    )
    // Outside Windows pwsh takes -l, and only as its first argument.
    const unix = createShellIntegration(root, { platform: 'darwin' }).launch({
      terminalId,
      shellPath: '/opt/homebrew/bin/pwsh',
      kind: 'pwsh',
      promptMode: 'shell',
    })!
    expect(unix.argv.slice(0, 3)).toEqual(['/opt/homebrew/bin/pwsh', '-l', '-NoLogo'])
  })

  test('the loader quotes the script path for PowerShell', () => {
    expect(pwshLoader("C:\\Users\\O'Brien\\init.ps1")).toBe(
      ". ([ScriptBlock]::Create([IO.File]::ReadAllText('C:\\Users\\O''Brien\\init.ps1')))"
    )
  })

  test('the script reads the same in every PowerShell and keeps the key out of child processes', () => {
    const script = wrapperFiles().find(([path]) => path === 'pwsh/init.ps1')?.[1]
    expect(script).toBeDefined()
    // No backtick escapes (5.1 lacks some) and no non-ASCII text (5.1 reads files as ANSI).
    expect(script).not.toContain('`')
    // oxlint-disable-next-line no-control-regex
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(script!)).toBe(true)
    // The key lands in a shell variable and every ADEA_ variable leaves the environment.
    expect(script).toContain('[IO.File]::ReadAllText($env:ADEA_SHELL_KEY_FILE)')
    for (const name of [
      'ADEA_SHELL_KEY_FILE',
      'ADEA_SHELL_HELPERS',
      'ADEA_SHELL_CACHE',
      'ADEA_PROMPT_MODE',
    ])
      expect(script).toContain(`'${name}'`)
    // The folder is reported from the FileSystem provider only, and the command start is chained
    // onto the person's own PSReadLine history handler.
    expect(script).toContain("$location.Provider.Name -eq 'FileSystem'")
    expect(script).toContain('__adea_emit P $location.ProviderPath')
    expect(script).toContain('$global:__adea_prev_history.Invoke($line)')
  })
})

describe('Windows cwd tracking', () => {
  test('drive and UNC folders are absolute; relative ones are not', () => {
    expect(isAbsoluteCwd('C:\\work')).toBe(true)
    expect(isAbsoluteCwd('c:/work')).toBe(true)
    expect(isAbsoluteCwd('\\\\server\\share\\repo')).toBe(true)
    expect(isAbsoluteCwd('/home/me')).toBe(true)
    expect(isAbsoluteCwd('C:work')).toBe(false)
    expect(isAbsoluteCwd('work\\adea')).toBe(false)
    expect(isAbsoluteCwd('\\\\')).toBe(false)
  })

  test('the folder relative to a Windows worktree uses / and ignores case', () => {
    const root = 'C:\\work\\adea'
    expect(worktreeRelativeCwd('C:\\work\\adea', root)).toBe('.')
    expect(worktreeRelativeCwd('c:\\Work\\Adea\\', root)).toBe('.')
    expect(worktreeRelativeCwd('C:\\work\\adea\\apps\\desktop', root)).toBe('apps/desktop')
    expect(worktreeRelativeCwd('C:/work/adea/apps', root)).toBe('apps')
    expect(worktreeRelativeCwd('C:\\work\\adea-other', root)).toBe('')
    expect(worktreeRelativeCwd('C:\\work', root)).toBe('')
    expect(worktreeRelativeCwd('D:\\work\\adea', root)).toBe('')
    expect(worktreeRelativeCwd('C:\\work\\adea\\..\\x', root)).toBe('')
    expect(worktreeRelativeCwd('C:\\', 'C:\\')).toBe('.')
    expect(worktreeRelativeCwd('C:\\work', 'C:\\')).toBe('work')
    expect(worktreeRelativeCwd('\\\\nas\\share\\repo\\src', '\\\\nas\\share\\repo')).toBe('src')
  })

  test('a verified Windows P is followed by the W event the Files tree reads', () => {
    const key = 'k'.repeat(32)
    const seen: string[] = []
    const filter = createShellEventFilter(key, (event) => seen.push(event.payload), 'C:\\work')
    const out = new TextDecoder().decode(
      filter.filter(new TextEncoder().encode(`\x1b]6973;${key};1;P;C:\\work\\adea\x07`))
    )
    expect(out).toBe('\x1b]6974;P;C:\\work\\adea\x07\x1b]6974;W;adea\x07')
    expect(seen).toEqual(['C:\\work\\adea'])
    const state = new TextDecoder().decode(
      encodeShellState(new Map([['P', 'C:\\work\\adea\\src']]), 'C:\\work\\adea')
    )
    expect(state).toBe('\x1b]6974;P;C:\\work\\adea\\src\x07\x1b]6974;W;src\x07')
  })
})

describe('Windows path completion', () => {
  const entry = (name: string, directory: boolean) =>
    ({ name, isDirectory: () => directory, isSymbolicLink: () => false }) as unknown as Dirent
  const tree: Record<string, Dirent[]> = {
    'C:\\work': [entry('Src', true), entry('setup.ps1', false), entry('.git', true)],
    'C:\\work\\Src': [entry('main.ts', false), entry('deep', true)],
    'D:\\data': [entry('logs', true)],
    'C:\\tools': [entry('bin', true)],
    'C:\\Users\\me\\Documents': [entry('notes.txt', false)],
  }
  const read: string[] = []
  const deps = {
    platform: 'win32' as const,
    home: 'C:\\Users\\me',
    readdir: (path: string) => {
      read.push(path)
      const folder = path.replace(/\\+$/, '').toLowerCase()
      const found = Object.entries(tree).find(([key]) => key.toLowerCase() === folder)
      if (!found) throw new Error('ENOENT')
      return found[1]
    },
    isDirectory: () => false,
  }
  const values = (cwd: string, prefix: string) =>
    completePath({ cwd, prefix }, deps).map((item) => item.value)

  test('names match without case and folders end with the separator typed', () => {
    expect(values('C:\\work', 's')).toEqual(['Src\\', 'setup.ps1'])
    expect(values('C:\\work', 'src\\')).toEqual(['src\\deep\\', 'src\\main.ts'])
    expect(values('C:\\work', 'src/m')).toEqual(['src/main.ts'])
    expect(values('C:\\work', 'src/d')).toEqual(['src/deep/'])
    expect(values('C:\\work', '')).not.toContain('.git\\')
  })

  test('drive letters, the current drive root, home and relative cwds', () => {
    expect(values('C:\\work', 'D:\\data\\')).toEqual(['D:\\data\\logs\\'])
    expect(values('C:\\work', 'd:/data/l')).toEqual(['d:/data/logs/'])
    expect(values('C:\\work', '\\tools\\')).toEqual(['\\tools\\bin\\'])
    expect(values('C:\\work', '~\\Documents\\n')).toEqual(['~\\Documents\\notes.txt'])
    expect(values('C:\\work', '~/Documents/')).toEqual(['~/Documents/notes.txt'])
    expect(values('work', 's')).toEqual([])
    expect(read).toContain('D:\\data')
  })
})

// ── A real PowerShell ─────────────────────────────────────────────────────────

/** pwsh or powershell.exe: on Windows from the real detection, elsewhere pwsh on a usual path. */
function realPowerShell(): string | undefined {
  if (process.platform === 'win32')
    return detectShells(nodeShellDetectionDeps()).find((shell) => shell.kind === 'pwsh')?.path
  for (const dir of [
    '/usr/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/opt/microsoft/powershell/7',
  ])
    if (existsSync(join(dir, 'pwsh'))) return join(dir, 'pwsh')
  return undefined
}

const powershell = realPowerShell()
if (!powershell && process.env.ADEA_TERMINAL_REQUIRE_POWERSHELL === '1') {
  throw new Error(
    'The Windows desktop release must exercise its terminal wrapper in real PowerShell'
  )
}

describe.skipIf(!powershell)('PowerShell wrapper in a real PowerShell', () => {
  test('reports the shell, commands, exit codes and the folder after cd, and leaves no ADEA_ variable', async () => {
    const root = tempRoot()
    const target = mkdtempSync(join(tmpdir(), 'adea-win-cd-'))
    roots.push(target)
    const integration = createShellIntegration(root)
    const terminalId = '11111111-2222-4333-8444-666666666666'
    const launch = integration.launch({
      terminalId,
      shellPath: powershell!,
      kind: 'pwsh',
      promptMode: 'adea',
    })!
    const loader = launch.argv.at(-1)!
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
    // The host calls prompt and PSReadLine calls the history handler; here the script does both.
    const script = [
      // $LASTEXITCODE is unset until a program has run, which strict mode makes an error to read.
      'Set-StrictMode -Version Latest',
      loader,
      '$null = prompt',
      "__adea_preexec 'child exits 3'",
      `& ${quote(powershell!)} -NoLogo -NoProfile -NonInteractive -Command 'exit 3'`,
      '$null = prompt',
      "[Console]::Write('lec=' + $LASTEXITCODE + ';')",
      // A failed cmdlet leaves that 3 in $LASTEXITCODE; it is not this command's exit code.
      "__adea_preexec 'Get-Item nosuch'",
      'Get-Item nosuch -ErrorAction SilentlyContinue',
      '$null = prompt',
      `__adea_preexec ${quote(`cd ${target}`)}`,
      `Set-Location -LiteralPath ${quote(target)}`,
      '$null = prompt',
      "[Console]::Write('leak=' + @(Get-ChildItem Env: | Where-Object { $_.Name -like 'ADEA_*' }).Count + ';')",
    ].join('\n')
    const env = { ...process.env, ...launch.env }
    // The hosted build requires PowerShell in the test runner, not in the shell under test.
    delete env.ADEA_TERMINAL_REQUIRE_POWERSHELL
    const proc = Bun.spawn(
      [powershell!, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      }
    )
    const [raw] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    const filter = createShellEventFilter(integration.keyFor(terminalId))
    const output = new TextDecoder().decode(filter.filter(new TextEncoder().encode(raw)))
    // oxlint-disable-next-line no-control-regex
    const events = [...output.matchAll(/\x1b\]6974;([A-Z]);([^\x07]*)\x07/g)].map((match) => ({
      kind: match[1]!,
      payload: match[2]!,
    }))
    expect(output).not.toContain('6973')
    expect(events[0]!.kind).toBe('S')
    // `insert` needs PSReadLine on Windows, which a shell without a console may not load.
    expect(events[0]!.payload).toMatch(/^(pwsh|powershell);adea(;insert)?$/)
    expect(events.filter((event) => event.kind === 'A')).toHaveLength(4)
    expect(events.filter((event) => event.kind === 'C').map((event) => event.payload)).toEqual([
      'child exits 3',
      'Get-Item nosuch',
      `cd ${target}`,
    ])
    expect(events.filter((event) => event.kind === 'D').map((event) => event.payload)).toEqual([
      '3',
      '1',
      '0',
    ])
    const cwds = events.filter((event) => event.kind === 'P').map((event) => event.payload)
    expect(cwds).toHaveLength(4)
    expect(cwds.every(isAbsoluteCwd)).toBe(true)
    // PowerShell can expand 8.3 names in TEMP. Verify the directory, not its spelling.
    expect(realpathSync.native(cwds.at(-1)!).toLowerCase()).toBe(
      realpathSync.native(target).toLowerCase()
    )
    // The wrapper's own git calls never change the exit code the person sees.
    expect(output).toContain('lec=3;')
    expect(output).toContain('leak=0;')
  }, 30_000)
})
