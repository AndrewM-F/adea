import { describe, expect, test } from 'bun:test'

import { HARNESS_CATALOG, harnessCatalogEntry, harnessInstallable } from '../src/harness-catalog'

describe('harness catalog', () => {
  test('Claude Code, Codex and Pi lead, in that order, and only they are preferred', () => {
    expect(HARNESS_CATALOG.slice(0, 3).map((entry) => entry.id)).toEqual([
      'claude-code',
      'codex',
      'pi',
    ])
    expect(HARNESS_CATALOG.filter((entry) => entry.preferred).map((entry) => entry.id)).toEqual([
      'claude-code',
      'codex',
      'pi',
    ])
  })

  test('each id is listed once and every installer is an https URL or an npm package', () => {
    const ids = HARNESS_CATALOG.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of HARNESS_CATALOG) {
      expect(entry.homepage).toStartWith('https://')
      const install = entry.install
      if (install?.kind === 'script') {
        expect(install.url).toStartWith('https://')
        if (install.windowsUrl) expect(install.windowsUrl).toStartWith('https://')
        // The command line is built from these: nothing that could break out of a quoted word.
        expect(install.url).not.toMatch(/['"\s;|&$`]/)
      }
      if (install?.kind === 'npm') expect(install.package).toMatch(/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/)
    }
  })

  test('Windows installs only what has a PowerShell installer or ships on npm', () => {
    expect(harnessInstallable('pi', 'win32')).toBe(true)
    expect(harnessInstallable('gemini', 'win32')).toBe(true)
    expect(harnessInstallable('opencode', 'win32')).toBe(false)
    expect(harnessInstallable('opencode', 'darwin')).toBe(true)
    expect(harnessInstallable('unknown', 'darwin')).toBe(false)
    expect(harnessCatalogEntry('pi')?.install).toMatchObject({ url: 'https://pi.dev/install.sh' })
  })
})
