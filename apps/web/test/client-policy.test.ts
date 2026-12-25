import { describe, expect, test } from 'bun:test'
import {
  desktopOnlyClientModule,
  forbiddenClientModule,
  octyPageClientModule,
  PRIVATE_ENV_NAMES,
  PUBLIC_ENV_NAMES,
} from '../start/client-policy.ts'

describe('pure browser dependency boundaries', () => {
  test.each([
    '/repo/node_modules/next/dist/server.js',
    'next/headers',
    'next/server?client',
    'server-only',
    '/repo/packages/db/src/connection.ts',
    '/repo/packages/db/dist/index.js',
    '/node_modules/@adea-ai/db/index.js',
    '/node_modules/@adea-ai/sdk/index.js',
    '/node_modules/@adea-ai/contracts/index.js',
    '/node_modules/@adea-ai/contracts/dist/schemas.js',
    '/repo/apps/web/src/server/auth.ts',
    '/repo/packages/auth/src/config.ts',
    '/repo/packages/auth/src/better-auth-server.ts',
    '/node_modules/@adea-ai/auth/dist/server.js',
    '/node_modules/@adea-ai/auth/dist/better-auth-server.js',
    '/node_modules/better-auth/dist/index.mjs',
    '/node_modules/better-auth/dist/api/index.mjs',
    '/repo/apps/web/src/start/worker.ts',
    '/node_modules/react/index.js',
    '/node_modules/react-dom/client.js',
    '/node_modules/scheduler/index.js',
    '/node_modules/@types/react/index.d.ts',
    '/node_modules/@radix-ui/react-dialog/index.js',
    '/node_modules/@base-ui/react/index.js',
    '/node_modules/next-themes/index.js',
    '/node_modules/nuqs/index.js',
    '/node_modules/lucide-react/index.js',
    '/node_modules/@tanstack/react-query/index.js',
  ])('rejects host-only or incompatible dependency %s', (path) =>
    expect(forbiddenClientModule(path)).toBe(true)
  )

  test.each([
    '/repo/node_modules/solid-js/web/dist/web.js',
    '/repo/packages/types/src/index.ts',
    '/repo/packages/auth/src/session.ts',
    '/repo/node_modules/@adea-ai/ui/dist/index.js',
    '/repo/node_modules/better-auth/dist/client/index.mjs',
    '/repo/node_modules/@tanstack/solid-query/index.js',
    '/repo/apps/web/src/components/workspace.tsx',
    // The device relay envelopes' digest helper; the rest of the package stays host-only.
    '/node_modules/@adea-ai/contracts/dist/canonical-json.js',
    // The device-sync wire schemas the Synced section reads the encrypted log with (zod only).
    '/node_modules/@adea-ai/contracts/dist/device-sync.js',
    // The digest and timestamp schemas device-sync.js imports (zod only).
    '/node_modules/@adea-ai/contracts/dist/primitives.js',
  ])('retains permitted browser dependency %s', (path) =>
    expect(forbiddenClientModule(path)).toBe(false)
  )

  test('normalizes Windows separators without broad substring rejection', () => {
    expect(forbiddenClientModule('C:\\repo\\packages\\db\\src\\index.ts')).toBe(true)
    expect(forbiddenClientModule('/repo/server-only-helper/index.js')).toBe(false)
    expect(forbiddenClientModule('/repo/node_modules/reactive/index.js')).toBe(false)
  })

  test.each(['desktop-workspace-entry', 'dev-session-chat', 'version-dialog'])(
    'identifies native-only host %s',
    (name) => {
      expect(desktopOnlyClientModule(`/repo/apps/web/src/components/${name}.tsx`)).toBe(true)
      expect(desktopOnlyClientModule(`/repo/apps/web/src/components/${name}-helper.tsx`)).toBe(
        false
      )
    }
  )

  test('does not classify shared browser UI as a desktop-only host', () => {
    expect(desktopOnlyClientModule('/repo/apps/web/src/components/workspace-shell.tsx')).toBe(false)
    expect(
      desktopOnlyClientModule('C:\\repo\\apps\\web\\src\\components\\version-dialog.tsx')
    ).toBe(true)
  })

  test('keeps the native inventory diagnostic out of the production web graph', () => {
    expect(
      desktopOnlyClientModule(
        '/repo/packages/workspace-ui/src/native-session-inventory-diagnostic.tsx'
      )
    ).toBe(true)
    expect(
      desktopOnlyClientModule(
        'C:\\repo\\packages\\workspace-ui\\src\\native-session-inventory-diagnostic.tsx'
      )
    ).toBe(true)
    expect(desktopOnlyClientModule('/repo/packages/workspace-ui/src/runtime-nodes-pane.tsx')).toBe(
      false
    )
  })

  test.each([
    ['<repository>/apps/web/src/components/remote/dev-page.tsx', true],
    ['<repository>/apps/web/src/start/routes/_remote.tsx', true],
    ['<repository>/apps/web/src/start/routes/_remote/home/index.tsx?tsr-split=component', true],
    ['<repository>/apps/web/src/components/remote-child-dev-view.tsx', false],
    ['<repository>/apps/web/src/start/routes/index.tsx', false],
  ])('knows an Octy page the desktop client must not hold: %s', (path, expected) => {
    expect(octyPageClientModule(path)).toBe(expected)
  })

  test('keeps private bindings out of the explicit public substitution list', () => {
    expect(PUBLIC_ENV_NAMES).toEqual([
      'ADEA_PUBLIC_WORLD_URL',
      'ADEA_PUBLIC_HQ_URL',
      'ADEA_PUBLIC_DEPLOY_GIT_COMMIT_SHA',
    ])
    for (const name of PRIVATE_ENV_NAMES) expect(PUBLIC_ENV_NAMES).not.toContain(name)
    for (const name of [
      'DATABASE_URL',
      'CONTROL_PLANE_API_TOKEN',
      'CONTROL_PLANE_SIGNING_KEY',
      'AUTH_SECRET',
      'AUTH_DATABASE_URL',
      'AUTH_BASE_URL',
    ])
      expect(PRIVATE_ENV_NAMES).toContain(name)
  })
})

describe('Effect and server-only auth stay out of the browser graph', () => {
  test.each([
    '/repo/node_modules/effect/dist/Effect.js',
    '/repo/node_modules/effect/unstable/http/index.js',
    '/repo/node_modules/.bun/effect@4.1.4/node_modules/effect/dist/index.js',
    '/repo/node_modules/@effect/platform/dist/index.js',
    '/repo/node_modules/@effect/platform-node/dist/index.js',
    '/repo/apps/web/src/server/effect/boundary.ts',
  ])('refuses Effect runtime module %s', (path) => {
    expect(forbiddenClientModule(path)).toBe(true)
  })

  test.each([
    '/repo/packages/auth/src/server.ts',
    '/repo/packages/auth/src/start.ts',
    '/repo/packages/auth/src/config.ts',
    '/repo/packages/auth/src/security.ts',
    '/repo/packages/auth/src/desktop-server.ts',
    '/repo/packages/auth/src/desktop-http-server.ts',
    '/repo/packages/auth/src/better-auth-server.ts',
    '/repo/packages/auth/dist/server.js',
    '/repo/packages/auth/dist/start.js',
    '/node_modules/@adea-ai/auth/dist/server.js',
    '/node_modules/@adea-ai/auth/dist/start.js',
    '/node_modules/@adea-ai/auth/dist/config.js',
    '/node_modules/@adea-ai/auth/dist/security.js',
    '/node_modules/@adea-ai/auth/dist/desktop-server.js',
    '/node_modules/@adea-ai/auth/dist/desktop-http-server.js',
    '/node_modules/@adea-ai/auth/dist/better-auth-server.js',
  ])('refuses server-only auth subpath %s', (path) => {
    expect(forbiddenClientModule(path)).toBe(true)
  })

  test.each([
    '/repo/packages/auth/src/client.ts',
    '/repo/packages/auth/src/authorization.ts',
    '/node_modules/@adea-ai/auth/dist/client.js',
    '/node_modules/@adea-ai/auth/dist/authorization.js',
  ])('retains browser-safe auth subpath %s', (path) => {
    expect(forbiddenClientModule(path)).toBe(false)
  })

  test('similarly named packages stay allowed', () => {
    expect(forbiddenClientModule('/repo/node_modules/effector/index.js')).toBe(false)
    expect(forbiddenClientModule('/repo/node_modules/effect-ui/index.js')).toBe(false)
    expect(forbiddenClientModule('/repo/node_modules/@effectful/core/index.js')).toBe(false)
  })
})
