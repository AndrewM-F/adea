import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLOUD_ORIGIN_SOURCE,
  allowedOriginsFor,
  canonicalCloudOrigin,
  isLoopbackOrigin,
  scanDesktopOrigins,
  scanSource,
} from './check-desktop-origins.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))

// The desktop client talks only to the exact cloud origin baked in at build
// time. These assertions keep that a single fact: one literal in
// `apps/desktop/scripts/cloud-config.ts`, validated by the desktop client
// build script and injected into the web app's desktop build as
// `__ADEA_DESKTOP_CLOUD_ORIGIN__`, with no restatement anywhere else. The
// scanner itself is exercised below so the gate cannot pass by failing to look.
const record = (mode: string, cloudOrigin: string) => JSON.stringify({ mode, cloudOrigin })

describe('desktop cloud-origin pin', () => {
  test('keeps one JavaScript literal for the cloud origin', async () => {
    expect(await canonicalCloudOrigin(root)).toBe('https://octy.ink')

    const configSource = await readFile(join(root, CLOUD_ORIGIN_SOURCE), 'utf8')
    expect(configSource).toContain("const DEFAULT_CLOUD_ORIGIN = 'https://octy.ink'")

    // The desktop client build validates that same module and hands the value
    // to the web app's desktop build; the web config never restates it.
    const clientBuild = await readFile(join(root, 'scripts/desktop/client.ts'), 'utf8')
    expect(clientBuild).toContain("from '../../apps/desktop/scripts/cloud-config.ts'")
    expect(clientBuild).toContain('ADEA_DESKTOP_CLOUD_ORIGIN')
    expect(clientBuild).not.toMatch(/https:\/\/[a-z0-9.-]+/i)

    const viteConfig = await readFile(join(root, 'apps/web/vite.desktop.config.ts'), 'utf8')
    expect(viteConfig).toContain('process.env.ADEA_DESKTOP_CLOUD_ORIGIN')
    expect(viteConfig).toContain('__ADEA_DESKTOP_CLOUD_ORIGIN__')
    expect(viteConfig).not.toMatch(/https:\/\/[a-z0-9.-]+/i)
  })

  test('injects the origin into the single-UI client instead of restating it', async () => {
    const runtime = await readFile(join(root, 'apps/web/src/lib/desktop-runtime.ts'), 'utf8')

    expect(runtime).toContain('declare const __ADEA_DESKTOP_CLOUD_ORIGIN__: string')
    expect(runtime).toContain('desktopCloudOrigin')
    expect(runtime).not.toMatch(/https:\/\/[a-z0-9.-]+/i)
  })

  test('serves the shell window from loopback only', async () => {
    const entry = await readFile(join(root, 'apps/desktop/shell/src/bun/index.ts'), 'utf8')
    const windowUrl = /url:\s*`([^`]+)`/.exec(entry)?.[1] ?? ''

    expect(windowUrl).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\$\{PORT\}\//)
    expect(entry).toContain("hostname: '127.0.0.1'")
    // A remote application URL is exactly what the loopback pin forbids.
    expect(entry).not.toContain('WebviewUrl::External')
    expect(entry).not.toContain('ADEA_WEB_URL')
    expect(isLoopbackOrigin(windowUrl.replace('${PORT}', '4789'))).toBe(true)
    expect(isLoopbackOrigin('https://adea.dev')).toBe(false)
    expect(isLoopbackOrigin('http://192.168.1.10:4789')).toBe(false)
  })

  test('one persisted build target drives the client and the shell', async () => {
    // Development builds target the local dev server; the hosted origin needs
    // the release build marker, or a named origin plus ADEA_ALLOW_HOSTED_CLOUD.
    const clientBuild = await readFile(join(root, 'scripts/desktop/client.ts'), 'utf8')
    expect(clientBuild).toContain("release: process.env.ADEA_DESKTOP_RELEASE_BUILD === 'true'")
    expect(clientBuild).toContain('allowHosted: process.env.ADEA_ALLOW_HOSTED_CLOUD')
    expect(clientBuild).toContain('ADEA_DESKTOP_CLOUD_ORIGIN: target.cloudOrigin')
    expect(clientBuild).toContain('serializeDesktopTarget(target)')
    expect(clientBuild).not.toContain('DEFAULT_CLOUD_ORIGIN')

    // The shell reads the record the client build wrote and never infers its
    // target from how it was launched (packaged or not is not release intent).
    const entry = await readFile(join(root, 'apps/desktop/shell/src/bun/index.ts'), 'utf8')
    expect(entry).toContain('resolveCloudOrigin(CLIENT_ROOT)')
    expect(entry).not.toMatch(/resolveCloudOrigin\([^)]*packaged/)
    const proxy = await readFile(join(root, 'apps/desktop/shell/src/cloud-proxy.ts'), 'utf8')
    expect(proxy).toContain('DESKTOP_TARGET_FILE')
    expect(proxy).not.toContain('DEFAULT_CLOUD_ORIGIN')
    expect(proxy).not.toMatch(/packaged/)

    // Only the release build (apps/desktop/scripts/build-release.ts, run by
    // the framework's release-assets workflow and the branch-only Windows
    // installer qualification) marks its bundled client as a release.
    const workflows = join(root, '.github/workflows')
    const names = await readdir(workflows).catch((error) => {
      if (error?.code !== 'ENOENT') throw error
      return []
    })
    for (const name of names) {
      if (!/\.ya?ml$/.test(name)) continue
      const workflow = await readFile(join(workflows, name), 'utf8')
      expect(workflow).not.toContain('ADEA_ALLOW_HOSTED_CLOUD')
      expect(workflow).not.toContain('ADEA_DESKTOP_RELEASE_BUILD')
    }
    const releaseBuild = await readFile(join(root, 'apps/desktop/scripts/build-release.ts'), 'utf8')
    expect(releaseBuild).toContain("ADEA_DESKTOP_RELEASE_BUILD: 'true'")
    expect(releaseBuild).not.toContain('ADEA_ALLOW_HOSTED_CLOUD')

    // ...and the staged app archive is checked for it before its installer is
    // qualified (release:inspect).
    const payloadGate = await readFile(
      join(root, 'scripts/desktop/verify-release-payload.ts'),
      'utf8'
    )
    expect(payloadGate).toContain('adea-desktop-target.json')
    expect(payloadGate).toContain("from '../../apps/desktop/scripts/verify-release-target.ts'")
    const inspect = await readFile(join(root, 'scripts/desktop/inspect-staged.ts'), 'utf8')
    expect(inspect).toContain('verifyReleasePayload(platform')
  })

  test('the release gate accepts only a release build for the hosted origin', async () => {
    const { assertReleaseTarget } =
      await import('../../apps/desktop/scripts/verify-release-target.ts')
    expect(assertReleaseTarget(record('release', 'https://octy.ink'))).toEqual({
      mode: 'release',
      cloudOrigin: 'https://octy.ink',
    })
    for (const text of [
      record('local', 'http://localhost:3000'),
      record('hosted-dev', 'https://octy.ink'),
      record('release', 'http://127.0.0.1:3210'),
      '',
      '{}',
    ]) {
      expect(() => assertReleaseTarget(text)).toThrow()
    }
  })

  test('allows the canonical origin only where it is defined', () => {
    const canonical = 'https://octy.ink'

    expect(
      allowedOriginsFor(CLOUD_ORIGIN_SOURCE, canonical).map((entry) => entry.origin)
    ).toContain(canonical)
    expect(
      allowedOriginsFor('apps/desktop/shell/src/bun/index.ts', canonical).map(
        (entry) => entry.origin
      )
    ).not.toContain(canonical)
    expect(
      allowedOriginsFor('apps/web/src/lib/desktop-runtime.ts', canonical).map(
        (entry) => entry.origin
      )
    ).not.toContain(canonical)
  })

  test('permits npm metadata only in the harness update module', () => {
    const origin = 'https://registry.npmjs.org'
    expect(
      allowedOriginsFor('apps/desktop/shell/src/dev-runtime/harness/update.ts', '').map(
        (entry) => entry.origin
      )
    ).toContain(origin)
    expect(
      allowedOriginsFor('apps/desktop/shell/src/bun/index.ts', '').map((entry) => entry.origin)
    ).not.toContain(origin)
  })

  test('allows no origin literal outside the allowlist', async () => {
    const violations = await scanDesktopOrigins(root, await canonicalCloudOrigin(root))

    expect(
      violations.map((violation) => `${violation.file}:${violation.line} ${violation.literal}`)
    ).toEqual([])
  })

  test('permits a fixed balance read only in its desktop host module', () => {
    const host = 'apps/desktop/shell/src/usage-limits.ts'
    const renderer = 'apps/web/src/lib/desktop-runtime.ts'
    const url = 'https://api.deepseek.com/user/balance'
    const cases = [
      [host, url, 0],
      [host, url + '/other', 1],
      [host, url + '?extra=1', 1],
      [renderer, url, 1],
    ] as const
    for (const [file, literal, count] of cases) {
      expect(
        scanSource("const endpoint = '" + literal + "'", file, allowedOriginsFor(file, undefined))
      ).toHaveLength(count)
    }
  })

  test('flags a stray origin so the gate cannot pass by not looking', () => {
    const allowed = [
      { origin: 'https://octy.ink', reason: 'canonical' },
      { origin: 'https://github.com', reason: 'release channel' },
    ]

    expect(
      scanSource(`const base = 'https://evil.example/api'\n`, 'apps/web/src/lib/x.ts', allowed)
    ).toEqual([
      {
        file: 'apps/web/src/lib/x.ts',
        line: 1,
        origin: 'https://evil.example',
        literal: 'https://evil.example',
      },
    ])
    // The canonical origin, the allowlist, loopback, comments, and `$schema`
    // metadata are not violations.
    expect(
      scanSource(
        [
          `fetch('https://octy.ink/api')`,
          `fetch('https://github.com/adea-ai/adea/releases')`,
          `const shell = 'http://127.0.0.1:4789'`,
          `"$schema": "https://schema.example/config",`,
          `// mirrors https://evil.example for the test`,
        ].join('\n'),
        'apps/web/src/lib/y.ts',
        allowed
      ).map((violation) => violation.line)
    ).toEqual([])
  })
})
