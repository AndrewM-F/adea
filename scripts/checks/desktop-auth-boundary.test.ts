import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { importAfterWorkspaceBuild } from '../build/workspace-build-prerequisite'

const root = fileURLToPath(new URL('../..', import.meta.url))
// The command surface's source imports built workspace packages, so it loads after the workspace
// build; the cases that only read source run either way.
const commands = await importAfterWorkspaceBuild(
  () => import('../../apps/desktop/shell/src/commands')
)
if (commands.unbuilt) console.warn(`skipping the command surface cases: ${commands.unbuilt}`)
const authModule = join(root, 'packages/auth/src/desktop.ts')
const shellCommands = join(root, 'apps/desktop/shell/src/commands.ts')

// The PKCE handoff is implemented once in `packages/auth/src/desktop.ts` and is
// shared by the browser and the shell; these assertions pin the parts of that
// contract the shell has to honour, and the shell-side commands that carry it
// (`desktop_auth_start` opens the system browser, `desktop_auth_take_callback`
// is a single read-and-clear).
describe('desktop authorization PKCE and callback invariants', () => {
  test('binds the callback to the adea scheme with a single-use S256 attempt', async () => {
    const source = await readFile(authModule, 'utf8')

    expect(source).toContain("const DESKTOP_CALLBACK_URI = 'adea://auth/callback'")
    expect(source).toContain("url.searchParams.set('code_challenge_method', 'S256')")
    expect(source).toContain("url.searchParams.set('response_type', 'code')")
    expect(source).toContain("url.searchParams.set('redirect_uri', attempt.redirectUri)")
    // Single use: a consumed attempt cannot be replayed.
    expect(source).toContain(
      "if (attempt.used) throw new Error('Desktop authorization was already consumed')"
    )
    expect(source).toContain('attempt.used = true')
    expect(source).toContain('await vault.clear()')
  })

  test('refuses callbacks that carry credentials, duplicates, or a mismatched state', async () => {
    const source = await readFile(authModule, 'utf8')

    for (const parameter of [
      'access_token',
      'id_token',
      'refresh_token',
      'session',
      'session_token',
    ]) {
      expect(source).toContain(`'${parameter}'`)
    }
    expect(source).toContain('FORBIDDEN_CALLBACK_PARAMETERS.some')
    expect(source).toContain('constantTimeEqual(attempt.state, state)')
    expect(source).toContain('constantTimeEqual(attempt.nonce, nonce)')
    expect(source).toContain('new Set(parameterNames).size !== parameterNames.length')
    expect(source).toContain('Desktop authorization callback is not trusted')
  })

  test('pins the authorization origin to HTTPS or loopback', async () => {
    const source = await readFile(authModule, 'utf8')

    expect(source).toContain("url.protocol !== 'https:'")
    expect(source).toContain("url.protocol === 'http:' && loopback")
    expect(source).toContain("throw new Error('Desktop auth origin must use HTTPS')")
    // The shared module never carries an origin literal of its own; the cloud
    // origin arrives as an argument from the client build.
    expect(source).not.toMatch(/https:\/\/[a-z0-9.-]+/i)
  })
})

describe('desktop shell auth commands', () => {
  test('implements the auth command family with one read-and-clear callback', async () => {
    const source = await readFile(shellCommands, 'utf8')

    expect(source).toContain('desktop_auth_start:')
    expect(source).toContain('desktop_auth_take_callback:')
    expect(source).toContain('desktop_auth_attempt_load')
    expect(source).toContain('desktop_auth_attempt_save')
    expect(source).toContain('desktop_auth_attempt_clear')
    // Anything that is not a credential-free authorize URL on the canonical
    // cloud origin is refused before the browser is opened (shell-side
    // defense in depth; the client owns the full validation).
    expect(source).toContain(
      "if (!isAcceptableAuthorizationUrl(url)) throw new Error('untrusted authorization url')"
    )
    // The sign-in page opens in the system browser, never in the shell window, and a browser that
    // did not open is an error the window shows rather than a silent wait.
    expect(source).toContain(
      'const openBrowser = options?.openBrowser ?? ((url: string) => openInSystemBrowser(url))'
    )
    expect(source).toMatch(
      /desktop_auth_start:[\s\S]*?openBrowser\(url\)[\s\S]*?throw new Error\('browser_open_failed'\)/
    )
    expect(source).toContain('const platform = options.platform ?? process.platform')
    expect(source).toContain("platform === 'darwin'")
    // The callback is read once and cleared in the same handler.
    expect(source.match(/clear\('auth-callback\.json'\)/g)).toHaveLength(1)
  })

  test.skipIf(!commands.module)('consumes the stored callback exactly once', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-auth-'))
    try {
      const callback = 'adea://auth/callback?code=code-123&nonce=nonce-123&state=state-123'
      mkdirSync(join(dataDir, 'desktop-state'), { recursive: true })
      writeFileSync(join(dataDir, 'desktop-state', 'auth-callback.json'), JSON.stringify(callback))
      const invoke = commands.module!.createCommandSurface(dataDir)

      expect(invoke('desktop_auth_take_callback')).toEqual({ ok: true, value: callback })
      expect(existsSync(join(dataDir, 'desktop-state', 'auth-callback.json'))).toBe(false)
      // The second read has nothing to hand out.
      expect(invoke('desktop_auth_take_callback')).toEqual({ ok: true, value: null })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test.skipIf(!commands.module)('refuses unknown commands instead of evaluating them', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-auth-'))
    try {
      const invoke = commands.module!.createCommandSurface(dataDir)

      expect(invoke('desktop_auth_surprise')).toEqual({
        error: 'unknown command: desktop_auth_surprise',
        ok: false,
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})

describe('desktop packaging and single-UI client boundary', () => {
  test('builds the single UI from the web workspace before the shell bundles it', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'apps/desktop/package.json'), 'utf8'))
    const apiManifest = JSON.parse(
      await readFile(join(root, 'packages/api-client/package.json'), 'utf8')
    )
    const frameworkManifest = JSON.parse(
      await readFile(join(root, 'node_modules/@adea-ai/app-framework/package.json'), 'utf8')
    )
    const clientBuild = await readFile(join(root, 'scripts/desktop/client.ts'), 'utf8')
    const shellRunner = await readFile(join(root, 'scripts/desktop/shell.ts'), 'utf8')
    const webBuild = await readFile(join(root, 'apps/web/vite.desktop.config.ts'), 'utf8')

    expect(manifest.scripts['shell:client:build']).toBe('bun scripts/client.ts')
    expect(manifest.scripts['shell:build']).toBe('bun scripts/shell.ts build')
    // The desktop host depends on the shared app framework, auth, dev view and relay
    // protocol packages and the api client, but it does not own a separate client dependency graph.
    expect(manifest.dependencies).toEqual({
      // The encrypted device-sync client the synced folder uses.
      '@adea-ai/api-client': 'workspace:*',
      '@adea-ai/app-framework': expect.stringMatching(/^\d+\.\d+\.\d+$/),
      '@adea-ai/auth': 'workspace:*',
      '@adea-ai/dev-view': 'workspace:*',
      // The device relay's signed keyrings and sealed envelopes.
      '@adea-ai/runtime-gateway-protocol':
        apiManifest.dependencies['@adea-ai/runtime-gateway-protocol'],
      // The host notification preference projection shared with the web client.
      // The desktop-side client ranks Direct session placement for the selected runtime.
      '@adea-ai/runtime-sdk': expect.stringMatching(/^\d+\.\d+\.\d+$/),
      '@adea-ai/types': 'workspace:*',
      // The shell's voice host (shell/src/voice.ts), pinned to the Voice app-framework's voice
      // host runs, so both use one copy.
      '@adea-ai/voice': frameworkManifest.dependencies['@adea-ai/voice'],
      // The native sidecar sandbox adapter is loaded by the shell, never the web client.
      '@anthropic-ai/sandbox-runtime': expect.stringMatching(/^\d+\.\d+\.\d+$/),
      // The skills manager's upstream adapter, pinned exactly (skills/upstream.ts).
      skills: '1.9.0',
    })
    // Its one dev dependency is release tooling, never bundled: app-framework's release
    // subpaths and release:* bins run from these tools.
    expect(manifest.devDependencies).toEqual({
      '@adea-ai/app-framework-release-tools': expect.stringMatching(/^\d+\.\d+\.\d+$/),
    })
    // The client build is the web app's own build pipeline, preceded by the
    // build of the workspace packages the web app consumes.
    expect(clientBuild).toContain("'bun', ['run', 'build:desktop-client-deps']")
    expect(clientBuild).toContain("'desktop:build'")
    expect(clientBuild).toContain('ADEA_DESKTOP_CLOUD_ORIGIN')
    // The SPA output is what the shell's static server serves; no second client.
    expect(webBuild).toContain('spa: { enabled: true')
    expect(webBuild).toContain("outDir: 'dist-desktop'")
    // The client boundary check lives in the bundle rules both web builds share.
    expect(webBuild).toContain("from './start/client-bundle.ts'")
    expect(webBuild).toContain('protectClientGraph()')
    expect(await readFile(join(root, 'apps/web/start/client-bundle.ts'), 'utf8')).toContain(
      'forbiddenClientModule'
    )
    // The client build runs before the shell bundling step.
    expect(shellRunner).toContain("['run', 'shell:client:build']")
    expect(shellRunner.indexOf("['run', 'shell:client:build']")).toBeLessThan(
      shellRunner.indexOf("['--bun', 'electrobun'")
    )
    // The client is always served from the bundle; no remote application URL.
    expect(shellRunner).not.toContain('ADEA_WEB_URL')
    expect(clientBuild).not.toContain('ADEA_WEB_URL')
  })

  test('keeps the host notification contract out of the client module graph', async () => {
    const loadedModules = new Set<string>()
    const entrypoint = join(
      root,
      'apps/desktop/shell/src/notifications/harness-run-notifications.ts'
    )
    const result = await Bun.build({
      entrypoints: [entrypoint],
      target: 'bun',
      // Walk the workspace sources, whether or not the packages' dist is built.
      conditions: ['development'],
      // No `outdir`, so the build stays in memory: `Bun.build` no longer takes `write`.
      plugins: [
        {
          name: 'desktop-notification-host-boundary',
          setup(build) {
            build.onLoad({ filter: /.*/ }, ({ path }) => {
              loadedModules.add(path.replaceAll('\\', '/'))
              return undefined
            })
          },
        },
      ],
    })

    expect(result.success).toBe(true)
    const normalizedEntry = entrypoint.replaceAll('\\', '/')
    const graph = [...loadedModules]
    expect(graph).toContain(normalizedEntry)
    expect(graph).toContain(
      join(root, 'packages/dev-view/src/chat/notifications/notification-model.ts').replaceAll(
        '\\',
        '/'
      )
    )
    expect(
      graph.filter((path) =>
        /(?:^|\/)(?:apps\/web|packages\/(?:ui|workspace-ui))(?:\/|$)|(?:^|\/)(?:solid-js|@kobalte\/core|@adea-ai\/(?:ui|workspace-ui)|xterm(?:-headless)?|@xterm)(?:\/|$)|\.(?:css|scss|less)$/.test(
          path
        )
      )
    ).toEqual([])

    const bundle = (await Promise.all(result.outputs.map((output) => output.text()))).join('\n')
    expect(bundle).not.toMatch(
      /(?:from\s*|import\()\s*["'](?:solid-js|@kobalte\/core|@adea-ai\/(?:ui|workspace-ui)|xterm(?:-headless)?|@xterm)/
    )
  })

  test('has no desktop-only component or stylesheet fork', async () => {
    expect(existsSync(join(root, 'apps/desktop/src'))).toBe(false)
    expect(existsSync(join(root, 'apps/desktop/vite.config.ts'))).toBe(false)
    expect(existsSync(join(root, 'apps/desktop/index.html'))).toBe(false)

    // The scene shell rules the deleted desktop stylesheet duplicated live in
    // the one shared stylesheet the web app loads.
    const webStyles = await readFile(join(root, 'apps/web/src/start/globals.css'), 'utf8')
    expect(webStyles).toContain('.workspace-scene-viewport [data-agent-hq-on-screen-controls]')
    expect(webStyles).toContain('- 0.45rem')
    expect(webStyles).not.toContain('width: 100vw')
    // The floating scene tools and view switcher retired with the top bar;
    // their safe-area chrome must not come back as dead rules.
    expect(webStyles).not.toContain('.workspace-scene-tools')
    expect(webStyles).not.toContain('.workspace-view-switcher')

    // The desktop runtime renders the shared navigation; only the start
    // surface is flag-guarded, and it uses shared auth-shell classes.
    const desktopEntry = await readFile(
      join(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
      'utf8'
    )
    expect(desktopEntry).toContain('<WorkspaceNavigation')
    expect(desktopEntry).toContain('class="auth-shell"')
    expect(desktopEntry).not.toContain('<style')
    expect(desktopEntry).not.toContain('.css')
  })

  test('enters the single-UI workspace after guest bootstrap', async () => {
    const client = await readFile(
      join(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
      'utf8'
    )
    const navigation = await readFile(
      join(root, 'apps/web/src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const workspace = await readFile(
      join(root, 'packages/apps/src/virtual/workspace-shell.tsx'),
      'utf8'
    )

    expect(client).toContain('bootstrapDesktopWorkspace')
    expect(client).toContain('<DesktopStartSurface')
    expect(client).toContain('      setSession,')
    expect(client).toContain('Try again')
    expect(navigation).toContain('<ApplicationShell')
    expect(navigation).toContain('globalWorkspaceRailSlots(')
    expect(navigation).toContain('<KeptAppRegions')
    expect(navigation).toContain('Sim: HostedSim')
    expect(workspace).toContain('component={props.Sim}')
    expect(workspace).toContain('<VirtualRoomControls')
  })

  test('puts optional authentication and identity settings behind the global rail', async () => {
    const desktop = await readFile(
      join(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
      'utf8'
    )
    const navigation = await readFile(
      join(root, 'apps/web/src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const rail = await readFile(
      join(root, 'packages/workspace-ui/src/global-workspace-rail.tsx'),
      'utf8'
    )
    const topBar = await readFile(
      join(root, 'apps/web/src/components/workspace-top-bar.tsx'),
      'utf8'
    )
    const notifications = await readFile(
      join(root, 'apps/web/src/components/notifications-control.tsx'),
      'utf8'
    )
    const bootstrapRoute = await readFile(
      join(root, 'apps/web/src/start/routes/api/workspaces/bootstrap.ts'),
      'utf8'
    )

    expect(desktop).toContain('account: {')
    expect(desktop).toContain('onSignIn:')
    expect(desktop).toContain('onSignOut:')
    // The framework's account menu opens Settings on Adea's Account section.
    expect(navigation).toContain("defaultSection: 'account'")
    expect(rail).toContain('{props.accountMenu}')
    // Notifications lives in the top bar now; the rail must not grow a second
    // disabled entry for it.
    expect(rail).not.toContain('Notifications (coming soon)')
    expect(topBar).toContain('{props.notifications}')
    expect(notifications).toContain('aria-label={notificationsName(count())}')
    expect(notifications).toContain(": 'Notifications'")
    // The bootstrap program lives in the lifecycle programs module; the route only runs it.
    const bootstrapPrograms = await readFile(
      join(root, 'apps/web/src/server/workspace-lifecycle-programs.ts'),
      'utf8'
    )
    expect(bootstrapRoute + bootstrapPrograms).toContain('getUserDisplayName')
  })

  test('resolves the guest principal on every desktop marketplace route', async () => {
    // The desktop app can run as a temporary guest until an account signs in. Bootstrap provisions
    // that guest, and the resolver recognizes its credential on every route without
    // `createTemporary` (proven over the real routes in protected-home-lifecycle.test.ts). Only
    // bootstrap creates a guest: a marketplace route answers a caller without a session 401, and
    // the client then browses the published catalog.
    const programs = readFileSync(
      join(root, 'apps/web/src/server/marketplace-route-programs.ts'),
      'utf8'
    )
    // Both programs resolve their caller in one place.
    expect(programs.match(/requestPrincipalEffect\(/g)).toHaveLength(1)
    expect(programs).toMatch(
      /const marketplaceCaller = [\s\S]*?requestPrincipalEffect\(authority, request, \{\s*database,?\s*\}\)/
    )
    for (const [route, name] of [
      ['catalog', 'marketplaceCatalogProgram'],
      ['install', 'marketplaceInstallProgram'],
    ]) {
      const source = readFileSync(
        join(root, `apps/web/src/start/routes/api/marketplace/${route}.ts`),
        'utf8'
      )
      expect(source).toContain(`${name}(request)`)
      const program =
        programs.split(`export function ${name}(`)[1]?.split('export function ')[0] ?? ''
      expect(program).toContain('yield* marketplaceCaller(request)')
      expect(program).not.toContain('requestPrincipalEffect(')
    }
  })

  test('never gates plugin browsing behind authentication', async () => {
    // The marketplace catalog is workspace-global and loads for every
    // session, guests included: the dialog must render the standard loading
    // skeleton and shared error states for everyone, with no sign-in gate.
    const dialog = await readFile(
      join(root, 'packages/workspace-ui/src/plugins-dialog.tsx'),
      'utf8'
    )
    expect(dialog).not.toContain('Sign in to browse plugins')
    expect(dialog).not.toContain('props.authenticated')
    // Only adding a plugin may offer sign-in; nothing about browsing reads it.
    const adding = dialog.indexOf('const update = async')
    expect(adding).toBeGreaterThan(0)
    expect([...dialog.matchAll(/props\.onSignIn/g)].map(({ index }) => index)).toEqual([
      dialog.indexOf('props.onSignIn', adding),
    ])

    const navigation = await readFile(
      join(root, 'apps/web/src/components/workspace-navigation.tsx'),
      'utf8'
    )
    // Scope the assertion to the PluginsDialog call site: the account rail
    // legitimately keeps its own sign-in action.
    const dialogCall = /<PluginsDialog[\s\S]*?\/>/.exec(navigation)?.[0] ?? ''
    expect(dialogCall).toContain('<PluginsDialog')
    expect(dialogCall).not.toContain('authenticated=')
  })

  test('shares the complete version and changelog dialog across web and desktop', async () => {
    const navigation = await readFile(
      join(root, 'apps/web/src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const webVersion = await readFile(
      join(root, 'apps/web/src/components/version-dialog.tsx'),
      'utf8'
    )

    const desktopUpdate = await readFile(join(root, 'apps/web/src/lib/desktop-update.ts'), 'utf8')

    // One dialog: the desktop update surface is the framework's shared update
    // surface over the framework's desktop update adapter, behind the desktop flag.
    expect(webVersion).toContain('@adea-ai/app-framework/update-surface')
    expect(webVersion).toContain('createDesktopUpdateAdapter')
    expect(desktopUpdate).toContain('desktopUpdateAdapter')
    expect(desktopUpdate).toContain('isDesktopRuntime')
    expect(webVersion).toContain("'pre-release': 'Daily'")
    expect(navigation).toContain('<VersionDialog')
    // The public component now owns the complete presentation. Keep the same
    // changelog/release assertions against the actual installed consumer entry.
    const consumerEntry = Bun.resolveSync(
      '@adea-ai/ui/components/composites/update-dialog',
      join(root, 'packages/ui')
    )
    const publishedEntry = await readFile(consumerEntry, 'utf8')
    const componentImport = /import\s*\{\s*UpdateDialog\s*\}\s*from\s*["'](\.\/[^"']+)["']/.exec(
      publishedEntry
    )
    expect(componentImport).not.toBeNull()
    const publishedVersion = await readFile(
      new URL(componentImport![1], pathToFileURL(consumerEntry)),
      'utf8'
    )
    expect(publishedVersion).toContain('What changed in this release')
    expect(publishedVersion).toContain('Installed changelog')
    expect(publishedVersion).toContain('View releases')
    expect(existsSync(join(root, 'apps/desktop/src/version-dialog.tsx'))).toBe(false)
  })

  test('shares the global workspace rail and keeps account controls in settings', async () => {
    const navigation = await readFile(
      join(root, 'apps/web/src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const desktopEntry = await readFile(
      join(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
      'utf8'
    )
    const workspaceMount = await readFile(
      join(root, 'apps/web/src/start/workspace-mount.tsx'),
      'utf8'
    )
    const webStyles = await readFile(join(root, 'apps/web/src/start/globals.css'), 'utf8')
    const globalRail = await readFile(
      join(root, 'packages/workspace-ui/src/global-workspace-rail.tsx'),
      'utf8'
    )
    const settings = await readFile(
      join(root, 'packages/workspace-ui/src/workspace-settings.tsx'),
      'utf8'
    )
    const appearanceControl = await readFile(
      join(root, 'apps/web/src/components/workspace-appearance-control.tsx'),
      'utf8'
    )

    expect(workspaceMount).toContain('<SoundProvider>')
    expect(workspaceMount).toContain('<ThemeProvider {...THEME_STYLESHEETS}>')
    expect(navigation).toContain('<ApplicationUtilities')
    // The framework shell draws the rail, labelled after the application.
    expect(navigation).toContain('name="ADEA"')
    // Each view's rail label comes from its app definition (packages/apps), not from the rail.
    expect(globalRail).toContain('findWorkspaceApp(view)?.railLabel')
    // Appearance is not a rail entry (#425): the rail keeps the App Library. It has one
    // home, the framework's appearance editor in the top bar's right-pane panel; the Settings
    // Appearance tab only forwards there.
    expect(globalRail).not.toContain('label="Appearance"')
    expect(globalRail).toContain('label="App Library"')
    expect(appearanceControl).toContain('@adea-ai/app-framework/appearance-surface')
    expect(navigation).toContain('requestAppearancePanel')
    expect(settings).not.toContain('@adea-ai/app-framework/appearance-surface')
    // The framework's account menu is the rail's account trigger, named
    // "User settings"; the menu draws no Appearance item of its own.
    expect(navigation).toContain("label: 'User settings'")
    expect(navigation).toContain('appearance: false')
    // Updates are desktop-only: desktop hands the item to Adea's own update
    // surface, and the web menu leaves it out.
    expect(navigation).toContain("updates: props.platform === 'desktop' ? 'always' : 'updater'")
    expect(navigation).toContain('props.account.onOpenUpdates?.(opener)')
    expect(desktopEntry).toContain('onOpenUpdates: () => props.onUpdatesOpenChange(true)')
    expect(webStyles).not.toContain('max-width: calc(100vw - 2.5rem)')
  })

  test('deduplicates the Solid runtime across the packaged single UI', async () => {
    const viteConfig = await readFile(join(root, 'apps/web/vite.desktop.config.ts'), 'utf8')

    // One Solid runtime instance across the shell bundle; React never returns.
    expect(viteConfig).toContain("dedupe: ['solid-js']")
    expect(viteConfig).not.toContain('react')
  })

  test('registers the client half of the desktop callback handoff', async () => {
    const manifest = JSON.parse(await readFile(join(root, 'apps/web/package.json'), 'utf8'))
    const runtime = await readFile(join(root, 'apps/web/src/lib/desktop-runtime.ts'), 'utf8')

    // URL-scheme registration is a release-pipeline concern (documented in
    // docs/specs/desktop-auth.md); the client half stands on its own here.
    expect(manifest.dependencies['@adea-ai/auth']).toBe('workspace:*')
    expect(runtime).not.toContain('@adea-ai/auth/server')
    expect(runtime).not.toContain('server-only')
    expect(runtime).toContain('createDesktopHttpSessionBroker')
    expect(runtime).toContain('desktop_user_session_save')
  })

  test('uses one shared visual shell for browser and desktop authentication', async () => {
    const desktop = await readFile(
      join(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
      'utf8'
    )
    const web = await readFile(join(root, 'apps/web/src/start/routes/auth/sign-in.tsx'), 'utf8')
    const webStyles = await readFile(join(root, 'apps/web/src/start/globals.css'), 'utf8')
    const sharedStyles = await readFile(join(root, 'packages/ui/src/styles/auth-shell.css'), 'utf8')

    expect(webStyles).toContain("@import '@adea-ai/app-ui/auth-shell.css'")
    expect(desktop).toContain('class="auth-shell"')
    expect(web).toContain('class="auth-shell"')
    expect(sharedStyles).toContain('.auth-panel')
    expect(sharedStyles).toContain('[data-auth-title]')
    expect(sharedStyles).toContain('.auth-status')
    expect(sharedStyles).toContain('--auth-accent: var(--primary)')
    expect(sharedStyles).toContain('--auth-background: var(--background)')
  })

  test('provides cloud authorization, exchange, refresh, logout, and revocation handlers', async () => {
    for (const endpoint of ['authorize', 'exchange', 'refresh', 'logout', 'revoke']) {
      const route = await readFile(
        join(root, `apps/web/src/start/routes/api/auth/desktop/${endpoint}.ts`),
        'utf8'
      )
      // Every desktop endpoint is a dynamic server route. The CORS endpoints
      // (exchange/refresh/logout/revoke) add a preflight; authorize is a
      // top-level browser navigation and therefore has none.
      expect(route).toContain('createFileRoute')
      expect(route).toContain('server:')
      if (endpoint !== 'authorize') expect(route).toContain('OPTIONS')
    }

    const schema = await readFile(join(root, 'packages/db/src/schema/desktop-auth.ts'), 'utf8')
    expect(schema).toContain("'code_digest'")
    expect(schema).toContain("'credential_digest'")
    expect(schema).not.toMatch(/text\(["'](?:code|credential)["']\)/u)
  })

  test('provides an accessible browser sign-in handoff for desktop authorization', async () => {
    const authorize = await readFile(
      join(root, 'apps/web/src/start/routes/api/auth/desktop/authorize.ts'),
      'utf8'
    )
    const page = await readFile(join(root, 'apps/web/src/start/routes/auth/sign-in.tsx'), 'utf8')
    const form = await readFile(join(root, 'apps/web/src/components/sign-in-form.tsx'), 'utf8')
    const completionPage = await readFile(
      join(root, 'apps/web/src/start/routes/auth/desktop/complete.tsx'),
      'utf8'
    )
    const completionClient = await readFile(
      join(root, 'apps/web/src/components/desktop-auth-complete.tsx'),
      'utf8'
    )

    expect(authorize).toContain('createDesktopSignInUrl')
    expect(authorize).toContain('createDesktopCompletionUrl')
    expect(authorize).not.toContain('Authentication required')
    expect(page).toContain('normalizeDesktopAuthorizationReturnTo')
    expect(form).toContain('controlId="email"')
    expect(form).toContain('controlId="password"')
    expect(form).toContain('aria-live="polite"')
    expect(form).toContain('createAuthClientAdapter')
    expect(completionPage).toContain('class="auth-shell"')
    expect(completionClient).toContain('You can close this tab')
    expect(completionClient).toContain('parseDesktopCallbackFragment')
    expect(completionClient).toContain('window.history.replaceState')
  })

  test('keeps provider and server-only modules out of the desktop client graph', async () => {
    const sources = [
      'apps/web/src/lib/desktop-bridge.ts',
      'apps/web/src/lib/desktop-local-content.ts',
      'apps/web/src/lib/desktop-platform-services.ts',
      'apps/web/src/lib/desktop-private-content.ts',
      'apps/web/src/lib/desktop-runtime.ts',
      'apps/web/src/lib/desktop-update.ts',
      'apps/web/src/lib/desktop-workspace-session.ts',
      'apps/web/src/components/desktop-workspace-entry.tsx',
      'apps/web/src/components/workspace-navigation.tsx',
      'apps/web/src/components/workspace-navigation-entry.tsx',
    ]
    const violations: string[] = []
    for (const file of sources) {
      const source = await readFile(join(root, file), 'utf8')
      for (const token of ['@legacy-provider/auth', 'node:crypto', 'server-only', '@adea-ai/db']) {
        if (source.includes(token)) violations.push(`${file}: ${token}`)
      }
    }
    expect(violations).toEqual([])

    // The desktop build enforces the same boundary mechanically; this test
    // pins the plugin wiring in the build that produces the shell's client.
    const webBuild = await readFile(join(root, 'apps/web/vite.desktop.config.ts'), 'utf8')
    expect(webBuild).toContain('protectClientGraph()')
    const bundleRules = await readFile(join(root, 'apps/web/start/client-bundle.ts'), 'utf8')
    expect(bundleRules).toContain('Server-only or framework-server module in client')
  })
})
