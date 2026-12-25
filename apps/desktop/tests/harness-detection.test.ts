// Harness detection beyond the four native families: ACP harnesses (Cursor, Kiro, Devin, Hermes,
// Kilo, ...), install folders a GUI launch never has on PATH (mise, nvm, asdf), tool-manager shims,
// and the login shell PATH a Dock-launched app imports at boot.
import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { until } from '../../../packages/dev-view/tests/until'
import { createRuntimeConnectionInventory } from '../shell/src/dev-runtime/discovery/inventory'
import { harnessFamilySpec } from '../shell/src/dev-runtime/discovery/families'
import {
  importLoginShellPath,
  mergePathLists,
  parseLoginShellPath,
} from '../shell/src/dev-runtime/discovery/login-path'
import {
  appBundleBins,
  interpreterDirs,
  resolveExecutable,
  spawnVersionProbe,
  toolInstallBins,
} from '../shell/src/dev-runtime/discovery/probe'
import {
  createLocalExecutableDiscoverySource,
  defaultPathProbe,
} from '../shell/src/dev-runtime/discovery/source'
import { acpLaunchFor } from '../shell/src/dev-runtime/harness/acp-stdio-driver'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

function withHome(run: (home: string) => void | Promise<void>) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-detect-'))
    try {
      await run(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
}

function executable(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
}

describe('ACP harness families', () => {
  test(
    'an ACP harness in ~/.local/bin is found, offered, and launched with its own acp command',
    withHome(async (home) => {
      executable(join(home, '.local', 'bin', 'kiro-cli'))
      const identity = realpathSync(join(home, '.local', 'bin', 'kiro-cli'))
      const inventory = createRuntimeConnectionInventory({
        dataDir: join(home, 'data'),
        sources: [
          createLocalExecutableDiscoverySource({
            specs: [harnessFamilySpec('kiro')!],
            env: { HOME: home, PATH: '/nowhere' },
            versionProbe: async () => ({ ok: true, version: '2.21.3' }),
          }),
        ],
      })
      const snapshot = await inventory.discover(scope)
      expect(snapshot.connections).toHaveLength(1)
      const entry = snapshot.connections[0]!
      expect(entry.family).toBe('kiro')
      expect(entry.protocol).toBe('acp')
      expect(entry.acpAvailability).toBe('available')
      expect(entry.auth).toBe('ready')
      expect(entry.eligibility.eligible).toBe(true)
      expect(entry.executableLabel).toBe('kiro-cli (home)')

      const launch = acpLaunchFor(
        { family: 'kiro', executableIdentity: identity },
        { PATH: '/usr/bin' }
      )
      expect(launch?.argv).toEqual([identity, 'acp'])
      expect(launch?.env['PATH']).toBe(`${dirname(identity)}:/usr/bin`)
    })
  )

  test('each ACP family names the argv its CLI documents', () => {
    const argv = (family: string) => harnessFamilySpec(family)?.acpArgv
    expect(argv('antigravity')).toEqual(['acp'])
    expect(argv('cursor')).toEqual(['acp'])
    expect(argv('kiro')).toEqual(['acp'])
    expect(argv('devin')).toEqual(['acp'])
    expect(argv('hermes')).toEqual(['acp'])
    expect(argv('kilo')).toEqual(['acp'])
    expect(argv('gemini')).toEqual(['--acp'])
    expect(argv('opencode')).toEqual(['acp'])
    expect(harnessFamilySpec('cursor')?.executableNames).toEqual(['cursor-agent'])
    expect(harnessFamilySpec('kiro')?.envOverride).toBe('ADEA_HARNESS_KIRO_EXECUTABLE')
  })

  test('Antigravity resumes, and names the controls no route of it has (adea#450)', () => {
    const spec = harnessFamilySpec('antigravity')!
    expect(spec.capabilities).toContain('resume')
    expect(spec.sessionOperations).toContain('session.resume')
    const controls = ['steer_unsupported', 'timed_wake_unsupported', 'locked_read_only_unsupported']
    expect(spec.limitations).toEqual(expect.arrayContaining(controls))
    expect(harnessFamilySpec('gemini')!.limitations).toEqual(expect.arrayContaining(controls))
    expect(harnessFamilySpec('claude-code')!.limitations).not.toContain('steer_unsupported')
  })
})

describe('install folders outside a GUI PATH', () => {
  test(
    'a Node CLI installed under a mise Node version is found without mise on PATH',
    withHome((home) => {
      executable(
        join(home, '.local', 'share', 'mise', 'installs', 'node', '24.22.2', 'bin', 'gemini')
      )
      const found = resolveExecutable({
        spec: harnessFamilySpec('gemini')!,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        probe: defaultPathProbe(),
      })
      expect(found.found && found.identity).toBe(
        realpathSync(join(home, '.local/share/mise/installs/node/24.22.2/bin/gemini'))
      )
    })
  )

  test(
    'every installed nvm version is probed, newest first',
    withHome((home) => {
      for (const version of ['v18.20.0', 'v22.3.0', 'v20.11.1'])
        mkdirSync(join(home, '.nvm', 'versions', 'node', version, 'bin'), { recursive: true })
      const nvmBins = toolInstallBins({}, home, defaultPathProbe()).filter((dir) =>
        dir.includes('/.nvm/')
      )
      expect(nvmBins).toEqual([
        `${home}/.nvm/versions/node/v22.3.0/bin`,
        `${home}/.nvm/versions/node/v20.11.1/bin`,
        `${home}/.nvm/versions/node/v18.20.0/bin`,
      ])
    })
  )

  test(
    'a tool-manager shim keeps its own path instead of resolving to the manager',
    withHome((home) => {
      const mise = join(home, 'brew', 'bin', 'mise')
      executable(mise)
      const shims = join(home, '.local', 'share', 'mise', 'shims')
      mkdirSync(shims, { recursive: true })
      symlinkSync(mise, join(shims, 'goose'))
      const found = resolveExecutable({
        spec: harnessFamilySpec('goose')!,
        env: { HOME: home, PATH: shims },
        probe: defaultPathProbe(),
      })
      expect(found.found && found.identity).toBe(join(shims, 'goose'))
    })
  )
})

describe('an npm-installed harness on a bare PATH', () => {
  test(
    'probes and launches with the node of the install it came from',
    withHome(async (home) => {
      // <prefix>/bin/gemini -> ../lib/node_modules/gemini-cli/dist/index.js, with <prefix>/bin/node.
      const prefix = join(home, '.nvm', 'versions', 'node', 'v22.3.0')
      const script = join(prefix, 'lib', 'node_modules', 'gemini-cli', 'dist', 'index.js')
      mkdirSync(dirname(script), { recursive: true })
      writeFileSync(script, '#!/usr/bin/env node\n', { mode: 0o755 })
      mkdirSync(join(prefix, 'bin'), { recursive: true })
      symlinkSync('../lib/node_modules/gemini-cli/dist/index.js', join(prefix, 'bin', 'gemini'))
      // A stand-in node that answers any script with a version only this install reports.
      writeFileSync(join(prefix, 'bin', 'node'), '#!/bin/sh\necho 7.7.7\n', { mode: 0o755 })

      const found = resolveExecutable({
        spec: harnessFamilySpec('gemini')!,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        probe: defaultPathProbe(),
      })
      if (!found.found) throw new Error('gemini was not found')
      expect(found.identity).toBe(realpathSync(script))
      expect(interpreterDirs(found.identity)).toContain(`${realpathSync(prefix)}/bin`)

      const path = process.env.PATH
      process.env.PATH = '/usr/bin:/bin'
      try {
        expect(await spawnVersionProbe(found.identity, ['--version'])).toEqual({
          ok: true,
          version: '7.7.7',
        })
      } finally {
        process.env.PATH = path
      }

      const launch = acpLaunchFor(
        { family: 'gemini', executableIdentity: found.identity },
        { PATH: '/usr/bin:/bin' }
      )
      expect(launch?.env['PATH']?.split(':')).toContain(`${realpathSync(prefix)}/bin`)
    })
  )
})

describe('CLIs shipped inside apps', () => {
  const bundled = '/Applications/AI/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  const probe = {
    isRegularFile: (path: string) => path === bundled,
    realPath: (path: string) => path,
    listDirectory: (path: string) =>
      path === '/Applications' ? ['Safari.app', 'AI', '.hidden'] : [],
  }

  test('looks in /Applications, ~/Applications and plain folders inside them', () => {
    expect(appBundleBins(['Kiro CLI.app/Contents/MacOS'], '/Users/me', probe)).toEqual([
      '/Applications/Kiro CLI.app/Contents/MacOS',
      '/Applications/AI/Kiro CLI.app/Contents/MacOS',
      '/Users/me/Applications/Kiro CLI.app/Contents/MacOS',
    ])
  })

  test('finds the Codex CLI the ChatGPT app ships, after any standalone install', () => {
    const spec = harnessFamilySpec('codex')!
    const found = resolveExecutable({ spec, env: { HOME: '/Users/me', PATH: '/usr/bin' }, probe })
    expect(found.found && found.identity).toBe(bundled)
    expect(found.found && found.label).toBe('codex (app)')
    const standalone = resolveExecutable({
      spec,
      env: { HOME: '/Users/me', PATH: '/usr/bin' },
      probe: {
        ...probe,
        isRegularFile: (path) => path === bundled || path === '/Users/me/.local/bin/codex',
      },
    })
    expect(standalone.found && standalone.identity).toBe('/Users/me/.local/bin/codex')
  })
})

describe('login shell PATH', () => {
  test('reads only the PATH between the markers, past any profile noise', () => {
    expect(
      parseLoginShellPath('welcome!\n__ADEA_LOGIN_PATH_START__/a/bin:/b/bin__ADEA_LOGIN_PATH_END__')
    ).toBe('/a/bin:/b/bin')
    expect(parseLoginShellPath('no markers')).toBeUndefined()
  })

  test('appends new absolute directories after the app PATH, once each', () => {
    expect(mergePathLists('/usr/bin:/bin', '/opt/homebrew/bin:/usr/bin:relative:/x')).toBe(
      '/usr/bin:/bin:/opt/homebrew/bin:/x'
    )
  })

  test('importing updates the environment discovery reads', async () => {
    const env: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' }
    await importLoginShellPath(env, async () => '/Users/me/.local/bin:/usr/bin')
    expect(env['PATH']).toBe('/usr/bin:/bin:/Users/me/.local/bin')
    const unchanged: Record<string, string | undefined> = { PATH: '/usr/bin' }
    await importLoginShellPath(unchanged, async () => undefined)
    expect(unchanged['PATH']).toBe('/usr/bin')
  })

  /** A stand-in login shell: it records its arguments, prints `banner`, then runs `body`. */
  function scriptedShell(directory: string, body: string, banner = 'Last login: today'): string {
    const shell = join(directory, 'login-shell')
    writeFileSync(
      shell,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${directory}/args'\necho '${banner}'\n${body}\n`,
      { mode: 0o755 }
    )
    return shell
  }

  describe.if(process.platform !== 'win32')('the real login shell reader', () => {
    test("asks the person's shell as a login, interactive shell and keeps only its PATH", async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-login-path-'))
      try {
        // The shell runs the reader's own command with a PATH its profile extended.
        const shell = scriptedShell(directory, 'PATH="$PATH:/opt/profile/bin" exec /bin/sh -c "$2"')
        const env: Record<string, string | undefined> = { SHELL: shell, PATH: '/usr/bin:/bin' }
        await importLoginShellPath(env)
        expect(env['PATH']).toBe('/usr/bin:/bin:/opt/profile/bin')
        expect(readFileSync(join(directory, 'args'), 'utf8').split('\n')[0]).toBe('-ilc')
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

    test('a program the profile leaves running does not lose the PATH', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-login-path-'))
      try {
        // It keeps the shell's output open for longer than the reader waits.
        const shell = scriptedShell(
          directory,
          'sleep 7 &\nPATH="$PATH:/opt/profile/bin" exec /bin/sh -c "$2"'
        )
        const env: Record<string, string | undefined> = { SHELL: shell, PATH: '/usr/bin:/bin' }
        await importLoginShellPath(env)
        expect(env['PATH']).toBe('/usr/bin:/bin:/opt/profile/bin')
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }, 15_000)

    test('a profile slower than the wait still adds its PATH when it finishes', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-login-path-'))
      try {
        const shell = scriptedShell(
          directory,
          'sleep 6\nPATH="$PATH:/opt/profile/bin" exec /bin/sh -c "$2"'
        )
        const env: Record<string, string | undefined> = { SHELL: shell, PATH: '/usr/bin:/bin' }
        await importLoginShellPath(env)
        // The first scan goes ahead without it.
        expect(env['PATH']).toBe('/usr/bin:/bin')
        const both = '/usr/bin:/bin:/opt/profile/bin'
        await until(() => env['PATH'] === both, 'the late PATH', 10_000)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }, 20_000)

    test('a shell that prints no marked PATH or fails leaves PATH as it was', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-login-path-'))
      try {
        for (const body of ['exit 0', 'exit 7', "printf '__ADEA_LOGIN_PATH_START__'"]) {
          const env: Record<string, string | undefined> = {
            SHELL: scriptedShell(directory, body),
            PATH: '/usr/bin',
          }
          await importLoginShellPath(env)
          expect({ body, path: env['PATH'] }).toEqual({ body, path: '/usr/bin' })
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

    test('a shell that cannot be started leaves PATH as it was', async () => {
      const env: Record<string, string | undefined> = {
        SHELL: '/nonexistent/adea-login-shell',
        PATH: '/usr/bin',
      }
      await importLoginShellPath(env)
      expect(env['PATH']).toBe('/usr/bin')
    })

    test('a relative SHELL is not run; the platform shell is asked instead', async () => {
      const env: Record<string, string | undefined> = { SHELL: 'zsh', PATH: '/usr/bin' }
      await importLoginShellPath(env)
      // The platform shell answers with at least the PATH it was given, so nothing is lost.
      expect(env['PATH']!.split(':')[0]).toBe('/usr/bin')
    })
  })

  test(
    'a scan waits for the import before probing',
    withHome(async (home) => {
      const bin = join(home, 'login-only', 'bin')
      executable(join(bin, 'devin'))
      const env: Record<string, string | undefined> = { HOME: home, PATH: '/nowhere' }
      const ready = importLoginShellPath(env, async () => bin)
      const report = await createLocalExecutableDiscoverySource({
        specs: [harnessFamilySpec('devin')!],
        env,
        ready: () => ready,
        versionProbe: async () => ({ ok: true, version: '3000.12.43' }),
      }).discover({ scope, now: new Date(0).toISOString() })
      expect(report.connections.map((entry) => entry.family)).toEqual(['devin'])
    })
  )
})
