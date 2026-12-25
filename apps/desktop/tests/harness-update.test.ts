// How Settings › Harnesses updates an install: the command is read from where the install lives,
// runs as a fixed argv, and the newest version comes from the package's `latest` tag.
import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createLatestVersionCache,
  failureDetail,
  isNewerVersion,
  npmPackageOfPath,
  resolveHarnessUpdate,
  runHarnessUpdate,
  targetHarnessUpdate,
  unchangedUpdateNotice,
} from '../shell/src/dev-runtime/harness/update'

const none = () => false

describe('the update command for an install', () => {
  test('a bun global updates through bun, with the package its path names', () => {
    const update = resolveHarnessUpdate({
      executable: '/Users/a/.bun/install/global/node_modules/@openai/codex/bin/codex.js',
      exists: (path) => path === '/Users/a/.bun/bin/bun',
    })
    expect(update?.plan).toEqual({ manager: 'bun', command: 'bun add -g @openai/codex@latest' })
    expect(update?.argv).toEqual(['/Users/a/.bun/bin/bun', 'add', '-g', '@openai/codex@latest'])
    expect(update?.npmPackage).toBe('@openai/codex')
  })

  test("bun's cache-linked and isolated globals update through bun too", () => {
    // Codex as bun 1.3+ links it from its cache.
    const codex = resolveHarnessUpdate({
      executable:
        '/Users/a/.bun/install/cache/links/@openai+codex@0.169.0-abc/node_modules/@openai/codex/bin/codex.js',
      exists: (path) => path === '/Users/a/.bun/bin/bun',
    })
    expect(codex?.plan).toEqual({ manager: 'bun', command: 'bun add -g @openai/codex@latest' })
    expect(codex?.argv[0]).toBe('/Users/a/.bun/bin/bun')
    expect(codex?.npmPackage).toBe('@openai/codex')
    // OpenCode in bun's isolated store: `.bun` is a folder, never a package.
    const opencode = resolveHarnessUpdate({
      executable:
        '/Users/a/.bun/install/global/node_modules/.bun/@opencode+cli@2.3.0/node_modules/@opencode/cli/bin/opencode.exe',
      exists: none,
    })
    expect(opencode?.plan).toEqual({ manager: 'bun', command: 'bun add -g @opencode/cli@latest' })
    expect(opencode?.npmPackage).toBe('@opencode/cli')
  })

  test('an npm global updates with the npm beside the Node that owns it', () => {
    const prefix = '/Users/a/.local/share/mise/installs/node/24.22.2'
    const update = resolveHarnessUpdate({
      executable: `${prefix}/lib/node_modules/pi-acp/dist/index.js`,
      exists: (path) => path === `${prefix}/bin/npm`,
    })
    expect(update?.plan).toEqual({ manager: 'npm', command: 'npm install -g pi-acp@latest' })
    expect(update?.argv[0]).toBe(`${prefix}/bin/npm`)
    expect(update?.pathDirs).toContain(`${prefix}/bin`)
  })

  test('a pnpm global updates through pnpm', () => {
    const update = resolveHarnessUpdate({
      executable:
        '/Users/a/Library/pnpm/global/5/.pnpm/opencode-ai@1.2.3/node_modules/opencode-ai/bin/opencode',
      exists: none,
    })
    expect(update?.plan).toEqual({ manager: 'pnpm', command: 'pnpm add -g opencode-ai@latest' })
  })

  test('a yarn classic global updates through yarn', () => {
    const update = resolveHarnessUpdate({
      executable: '/Users/a/.config/yarn/global/node_modules/@google/gemini-cli/dist/index.js',
      exists: none,
    })
    expect(update?.plan).toEqual({
      manager: 'yarn',
      command: 'yarn global add @google/gemini-cli@latest',
    })
  })

  test('a Windows npm global uses the npm beside it', () => {
    const prefix = 'C:/Users/a/AppData/Roaming/npm'
    const update = resolveHarnessUpdate({
      executable: `${prefix}/node_modules/@openai/codex/bin/codex.js`,
      exists: (path) => path === `${prefix}/npm.cmd`,
    })
    expect(update?.plan.manager).toBe('npm')
    expect(update?.argv[0]).toBe(`${prefix}/npm.cmd`)
  })

  test('a Windows npm global found by its launcher updates through npm', () => {
    const prefix = 'C:/Users/a/AppData/Roaming/npm'
    const update = resolveHarnessUpdate({
      executable: 'C:\\Users\\a\\AppData\\Roaming\\npm\\gemini.cmd',
      spec: { npmPackage: '@google/gemini-cli' },
      exists: (path) => path === `${prefix}/node_modules/@google/gemini-cli/package.json`,
    })
    expect(update?.plan).toEqual({
      manager: 'npm',
      command: 'npm install -g @google/gemini-cli@latest',
    })
    expect(update?.argv[0]).toBe('npm.cmd')
    expect(update?.latestSource).toBe('@google/gemini-cli')
    // A launcher with no package beside it was not made by npm.
    expect(
      resolveHarnessUpdate({
        executable: 'C:\\tools\\gemini.cmd',
        spec: { npmPackage: '@google/gemini-cli' },
        exists: none,
      })
    ).toBeUndefined()
  })

  test('a Windows path into the package updates through npm too', () => {
    const update = resolveHarnessUpdate({
      executable:
        'C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
      exists: none,
    })
    expect(update?.plan.command).toBe('npm install -g @openai/codex@latest')
  })

  test('a volta tool updates through volta, never through the npm it wraps', () => {
    const update = resolveHarnessUpdate({
      executable:
        '/Users/a/.volta/tools/image/packages/@openai/codex/lib/node_modules/@openai/codex/bin/codex.js',
      exists: (path) => path === '/Users/a/.volta/bin/volta',
    })
    expect(update?.plan).toEqual({
      manager: 'volta',
      command: 'volta install @openai/codex@latest',
    })
    expect(update?.argv).toEqual(['/Users/a/.volta/bin/volta', 'install', '@openai/codex@latest'])
  })

  test('a mise npm tool is pinned to the newest version globally, then the old one is pruned', () => {
    // Pi installed with `mise use -g npm:@earendil-works/pi-coding-agent@1.6.1`: mise owns the
    // version folder and the exact pin in its config, so Pi's own `update` changes nothing, and
    // `mise upgrade --global` skips a tool no global config names and trusts an hour-old list.
    const update = resolveHarnessUpdate({
      executable:
        '/Users/a/.local/share/mise/installs/npm-earendil-works-pi-coding-agent/1.6.1/node_modules/.bin/pi',
      spec: { npmPackage: '@earendil-works/pi-coding-agent', selfUpdateArgv: ['update'] },
      exists: (path) => path === '/Users/a/.local/bin/mise',
    })
    expect(update?.plan).toEqual({
      manager: 'mise',
      command: 'mise use --global --pin npm:@earendil-works/pi-coding-agent@latest',
    })
    expect(update?.argv).toEqual([
      '/Users/a/.local/bin/mise',
      'use',
      '--global',
      '--pin',
      'npm:@earendil-works/pi-coding-agent@latest',
    ])
    expect(update?.env).toEqual({ MISE_FETCH_REMOTE_VERSIONS_CACHE: '0' })
    expect(update?.cleanup).toEqual([
      ['/Users/a/.local/bin/mise', 'prune', 'npm:@earendil-works/pi-coding-agent'],
    ])
    expect(update?.pathDirs).toContain('/Users/a/.local/bin')
    expect(update?.npmPackage).toBe('@earendil-works/pi-coding-agent')

    // With the registry's newest version known, mise is told it by name.
    const targeted = update && targetHarnessUpdate(update, '1.10.2')
    expect(targeted?.argv.at(-1)).toBe('npm:@earendil-works/pi-coding-agent@1.10.2')
    expect(targeted?.plan.command).toBe(
      'mise use --global --pin npm:@earendil-works/pi-coding-agent@1.10.2'
    )
    expect(update && targetHarnessUpdate(update, undefined)).toBe(update)
    expect(update && targetHarnessUpdate(update, '1.0.0; rm -rf /')).toBe(update)
  })

  test('only a mise update is aimed at a named version', () => {
    const plan = { manager: 'npm', command: 'npm install -g x@latest' } as const
    const update = { plan, argv: ['/usr/bin/npm', 'install', '-g', 'x@latest'], pathDirs: [] }
    expect(targetHarnessUpdate(update, '2.0.0')).toBe(update)
  })

  test('a mise tool with no npm request is left alone rather than handed to its own updater', () => {
    expect(
      resolveHarnessUpdate({
        executable: '/Users/a/.local/share/mise/installs/ubi-openai-codex/1.0.0/bin/codex',
        spec: { selfUpdateArgv: ['update'] },
        exists: none,
      })
    ).toBeUndefined()
  })

  test('a distro package updates through pacman, elevated for the desktop', () => {
    const pacman = (path: string) => path === '/usr/bin/pacman' || path === '/usr/bin/pkexec'
    const update = resolveHarnessUpdate({
      executable: '/usr/lib/claude-code/claude',
      exists: pacman,
    })
    expect(update?.plan).toEqual({
      manager: 'pacman',
      command: 'pacman -S --noconfirm claude-code',
    })
    expect(update?.argv).toEqual(['/usr/bin/pkexec', 'pacman', '-S', '--noconfirm', 'claude-code'])
    // No elevation helper: a window with no terminal cannot answer sudo, so nothing is offered.
    expect(
      resolveHarnessUpdate({
        executable: '/usr/lib/claude-code/claude',
        exists: (path) => path === '/usr/bin/pacman',
      })
    ).toBeUndefined()
  })

  test('a Homebrew formula or cask upgrades through brew, even when it wraps an npm package', () => {
    const formula = resolveHarnessUpdate({
      executable:
        '/opt/homebrew/Cellar/gemini-cli/0.9.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js',
      spec: { npmPackage: '@google/gemini-cli' },
      exists: (path) => path === '/opt/homebrew/bin/brew',
    })
    expect(formula?.plan).toEqual({ manager: 'brew', command: 'brew upgrade gemini-cli' })
    expect(formula?.argv).toEqual(['/opt/homebrew/bin/brew', 'upgrade', 'gemini-cli'])
    const cask = resolveHarnessUpdate({
      executable: '/opt/homebrew/Caskroom/devin/1.4.0/devin',
      exists: none,
    })
    expect(cask?.argv).toEqual(['brew', 'upgrade', '--cask', 'devin'])
    expect(cask?.npmPackage).toBeUndefined()
  })

  test("a vendor's own binary runs its own update command, and nothing else has one", () => {
    const own = resolveHarnessUpdate({
      executable: '/Users/a/.local/share/claude/versions/2.1.0',
      spec: { npmPackage: '@anthropic-ai/claude-code', selfUpdateArgv: ['update'] },
      exists: none,
    })
    expect(own?.plan).toEqual({ manager: 'self', command: '2.1.0 update' })
    expect(own?.argv).toEqual(['/Users/a/.local/share/claude/versions/2.1.0', 'update'])
    expect(own?.npmPackage).toBe('@anthropic-ai/claude-code')
    expect(
      resolveHarnessUpdate({ executable: '/usr/local/bin/devin', exists: none })
    ).toBeUndefined()
  })

  test('a path names its package only when it sits in node_modules', () => {
    expect(npmPackageOfPath('/x/node_modules/@scope/name/bin/a.js')).toBe('@scope/name')
    expect(npmPackageOfPath('/x/node_modules/name/a.js')).toBe('name')
    expect(npmPackageOfPath('/x/node_modules/$(rm -rf)/a.js')).toBeUndefined()
    expect(npmPackageOfPath('/usr/local/bin/claude')).toBeUndefined()
    expect(npmPackageOfPath('/x/node_modules/.pnpm/a@1/node_modules/a/bin/a')).toBe('a')
    // The platform build a wrapper pulls in is updated through the wrapper.
    expect(
      npmPackageOfPath(
        '/x/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/codex'
      )
    ).toBe('@openai/codex')
  })

  test('newer compares versions, not strings', () => {
    expect(isNewerVersion('0.10.0', '0.9.3')).toBe(true)
    expect(isNewerVersion('1.2.3', '1.2.3')).toBe(false)
    expect(isNewerVersion('1.2.2', '1.2.3')).toBe(false)
  })

  test("Cursor's dated builds order by date, and another build of the same day is newer", () => {
    expect(isNewerVersion('2026.12.02-8b70b6c', '2026.12.02-5c6ebdc')).toBe(true)
    expect(isNewerVersion('2026.12.02-5c6ebdc', '2026.12.02-5c6ebdc')).toBe(false)
    expect(isNewerVersion('2026.12.03-1111111', '2026.12.02-5c6ebdc')).toBe(true)
    expect(isNewerVersion('2026.11.30-8b70b6c', '2026.12.02-5c6ebdc')).toBe(false)
    // A semver prerelease is not a dated build.
    expect(isNewerVersion('1.2.3-beta', '1.2.3-alpha')).toBe(false)
  })

  test('a vendor binary with no package reads its newest build from the vendor feed', () => {
    const cursor = resolveHarnessUpdate({
      executable: '/Users/a/.local/share/cursor-agent/versions/2026.12.02-5c6ebdc/cursor-agent',
      spec: { selfUpdateArgv: ['update'], vendorLatest: 'cursor' },
      exists: none,
    })
    expect(cursor?.plan.manager).toBe('self')
    expect(cursor?.npmPackage).toBeUndefined()
    expect(cursor?.latestSource).toBe('vendor:cursor')
    // A self-updater with neither a package nor a feed has no newest version to offer.
    const goose = resolveHarnessUpdate({
      executable: '/Users/a/.local/bin/goose',
      spec: { selfUpdateArgv: ['update'] },
      exists: none,
    })
    expect(goose?.plan.manager).toBe('self')
    expect(goose?.latestSource).toBeUndefined()
  })

  test('an update that changes nothing says which manager had nothing to give', () => {
    expect(
      unchangedUpdateNotice(
        { manager: 'brew', command: 'brew upgrade gemini-cli' },
        'Gemini CLI',
        '0.9.0'
      )
    ).toBe(
      'brew upgrade gemini-cli finished, but Gemini CLI is still 0.9.0: Homebrew has no newer build yet.'
    )
    expect(
      unchangedUpdateNotice(
        { manager: 'mise', command: 'mise upgrade --global --bump --prune npm:pi' },
        'Pi',
        '1.6.1'
      )
    ).toContain('mise kept the version a project mise.toml pins')
  })
})

describe('running an update', () => {
  function fakeProgram(body: string) {
    const dir = mkdtempSync(join(tmpdir(), 'adea-update-'))
    const path = join(dir, 'tool')
    writeFileSync(path, `#!/bin/sh\necho "$@" > "${dir}/argv"\n${body}\n`)
    chmodSync(path, 0o755)
    return { dir, path, argv: () => readFileSync(join(dir, 'argv'), 'utf8').trim() }
  }

  test('runs the fixed argv; a failing or missing command rejects with a typed error', async () => {
    const ok = fakeProgram('exit 0')
    const bad = fakeProgram('exit 3')
    try {
      const plan = { manager: 'bun', command: 'bun add -g x@latest' } as const
      await runHarnessUpdate({ plan, argv: [ok.path, 'add', '-g', 'x@latest'], pathDirs: [] })
      expect(ok.argv()).toBe('add -g x@latest')
      await expect(
        runHarnessUpdate({ plan, argv: [bad.path], pathDirs: [] })
      ).rejects.toMatchObject({ code: 'unavailable' })
      await expect(
        runHarnessUpdate({ plan, argv: [join(ok.dir, 'missing')], pathDirs: [] })
      ).rejects.toMatchObject({ code: 'spawn_failed' })
    } finally {
      rmSync(ok.dir, { recursive: true, force: true })
      rmSync(bad.dir, { recursive: true, force: true })
    }
  })

  test('clean-up runs after the update with its env, and its failure never fails the update', async () => {
    const tool = fakeProgram(
      'echo "$MISE_FETCH_REMOTE_VERSIONS_CACHE" > "$(dirname "$0")/env"\nexit 0'
    )
    const prune = fakeProgram('exit 4')
    try {
      await runHarnessUpdate({
        plan: { manager: 'mise', command: 'mise use --global --pin npm:x@latest' },
        argv: [tool.path, 'use', '--global', '--pin', 'npm:x@latest'],
        pathDirs: [],
        env: { MISE_FETCH_REMOTE_VERSIONS_CACHE: '0' },
        cleanup: [[prune.path, 'prune', 'npm:x']],
      })
      expect(tool.argv()).toBe('use --global --pin npm:x@latest')
      expect(readFileSync(join(tool.dir, 'env'), 'utf8').trim()).toBe('0')
      expect(prune.argv()).toBe('prune npm:x')
    } finally {
      rmSync(tool.dir, { recursive: true, force: true })
      rmSync(prune.dir, { recursive: true, force: true })
    }
  })

  test('a failed update reports the known cause without passing through stderr', async () => {
    // mise's shape: progress on stdout, then one long line naming the failure on stderr.
    const failing = fakeProgram(
      [
        'echo "resolving 32 tools"',
        "printf '\\033[31m✗\\033[0m npm:x@2.0.0 1.0s · failed: aube install failed: npm provenance for x@2.0.0 did not verify: bad protocol version\\n' >&2",
        "printf 'ERROR Run with --verbose for more information\\n' >&2",
        'exit 1',
      ].join('\n')
    )
    try {
      const error = await runHarnessUpdate({
        plan: { manager: 'mise', command: 'mise upgrade --bump npm:x' },
        argv: [failing.path],
        pathDirs: [],
      }).then(
        () => undefined,
        (reason: unknown) => reason as { code: string; message: string }
      )
      expect(error?.code).toBe('unavailable')
      expect(error?.message).toBe(
        'mise upgrade --bump npm:x exited with 1: The package provenance check could not connect securely.'
      )
    } finally {
      rmSync(failing.dir, { recursive: true, force: true })
    }
  })

  test('a chatty manager still reports a recognized failure from the bounded tail', async () => {
    // More progress than a pipe buffer holds: the reason must survive the drain, not the exit.
    const chatty = fakeProgram(
      [
        'i=0',
        'while [ $i -lt 3000 ]; do echo "still working $i" >&2; i=$((i+1)); done',
        'echo "failed: the registry refused the tarball" >&2',
        'exit 1',
      ].join('\n')
    )
    try {
      const error = await runHarnessUpdate({
        plan: { manager: 'npm', command: 'npm install -g x@latest' },
        argv: [chatty.path],
        pathDirs: [],
      }).then(
        () => undefined,
        (reason: unknown) => reason as { code: string; message: string }
      )
      expect(error?.message).toBe(
        'npm install -g x@latest exited with 1: The package source did not provide the requested package.'
      )
    } finally {
      rmSync(chatty.dir, { recursive: true, force: true })
    }
  })
})

describe('safe package-update failure details', () => {
  test('maps colored output to fixed messages without copying the diagnostic', () => {
    expect(failureDetail('\u001b[31mERROR\u001b[0m E401 fixture-private-marker')).toBe(
      'The package source did not authorize the update.'
    )
    expect(failureDetail('EACCES fixture-private-marker')).toBe(
      'The package manager did not have permission to update the installation.'
    )
    expect(failureDetail('ETIMEDOUT fixture-private-marker')).toBe(
      'The package manager could not reach the package source.'
    )
  })

  test('does not quote unrecognized output', () => {
    expect(failureDetail('ERROR fixture-private-marker')).toBeUndefined()
    expect(failureDetail('downloading\ninstalling')).toBeUndefined()
    expect(failureDetail('')).toBeUndefined()
  })
})

describe('the newest published version', () => {
  test('is read once per package while fresh, and stays unknown when the registry fails', async () => {
    const calls: string[] = []
    let clock = 0
    const cache = createLatestVersionCache({
      now: () => clock,
      ttlMs: 1000,
      fetch: async (url) => {
        calls.push(url)
        if (url.includes('broken')) return new Response('nope', { status: 500 })
        return Response.json({ version: '2.0.0' })
      },
    })
    expect(cache.read('@openai/codex')).toBeUndefined()
    await cache.refresh(['@openai/codex', '@openai/codex', 'broken', 'not a package'])
    expect(calls).toEqual([
      'https://registry.npmjs.org/@openai%2Fcodex/latest',
      'https://registry.npmjs.org/broken/latest',
    ])
    expect(cache.read('@openai/codex')).toBe('2.0.0')
    expect(cache.read('broken')).toBeUndefined()
    await cache.refresh(['@openai/codex'])
    expect(calls).toHaveLength(2)
    clock = 2000
    await cache.refresh(['@openai/codex'])
    expect(calls).toHaveLength(3)
  })

  test("Cursor's newest build comes from the build its installer script downloads", async () => {
    const calls: string[] = []
    const cache = createLatestVersionCache({
      fetch: async (url) => {
        calls.push(url)
        return new Response(
          '#!/bin/sh\nDOWNLOAD_URL="https://downloads.cursor.com/lab/2026.12.02-8b70b6c/${OS}/${ARCH}/agent-cli-package.tar.gz"\n'
        )
      },
    })
    await cache.refresh(['vendor:cursor', 'vendor:unknown'])
    expect(calls).toEqual(['https://cursor.com/install'])
    expect(cache.read('vendor:cursor')).toBe('2026.12.02-8b70b6c')
    expect(cache.read('vendor:unknown')).toBeUndefined()
  })
})
