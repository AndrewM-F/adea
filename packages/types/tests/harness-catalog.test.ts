import { describe, expect, test } from 'bun:test'

import {
  HARNESS_CATALOG,
  harnessCatalogEntry,
  harnessInstallable,
  harnessInstallCommand,
} from '../src/harness-catalog'

describe('harness catalog', () => {
  test('Claude Code, Codex, Antigravity and Pi lead, in that order, and only they are preferred', () => {
    expect(HARNESS_CATALOG.slice(0, 4).map((entry) => entry.id)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'pi',
    ])
    expect(HARNESS_CATALOG.filter((entry) => entry.preferred).map((entry) => entry.id)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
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
    expect(harnessInstallable('antigravity', 'win32')).toBe(true)
    expect(harnessInstallable('gemini', 'win32')).toBe(true)
    expect(harnessInstallable('opencode', 'win32')).toBe(false)
    expect(harnessInstallable('opencode', 'darwin')).toBe(true)
    expect(harnessInstallable('unknown', 'darwin')).toBe(false)
    expect(harnessCatalogEntry('pi')?.install).toMatchObject({ url: 'https://pi.dev/install.sh' })
  })
})

describe('install commands for a machine ADEA cannot install on (adea#349)', () => {
  test("each is the harness's own installer, by the family a machine scan names", () => {
    expect(harnessInstallCommand('codex')).toBe(
      'curl -fsSL https://chatgpt.com/codex/install.sh | sh'
    )
    expect(harnessInstallCommand('claude')).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(harnessInstallCommand('agy')).toBe(
      'curl -fsSL https://antigravity.google/cli/install.sh | bash'
    )
    expect(harnessInstallCommand('gemini')).toBe('npm install -g @google/gemini-cli@latest')
    expect(harnessInstallCommand('goose')).toBe(
      'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash'
    )
    expect(harnessInstallCommand('hermes')).toBe(
      'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash -s -- --skip-setup'
    )
    expect(harnessInstallCommand('cursor-agent')).toBe(
      'curl -fsSL https://cursor.com/install | bash'
    )
    expect(harnessInstallCommand('kiro-cli')).toBe('curl -fsSL https://cli.kiro.dev/install | bash')
    expect(harnessInstallCommand('unknown')).toBeUndefined()
  })
})
