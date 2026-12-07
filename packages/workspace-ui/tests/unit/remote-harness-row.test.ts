// An SSH machine's harness rows in Settings › Machines › Agents (adea#349): a harness whose own
// version check fails there is shown as needing repair, with the command that reinstalls it, and a
// missing one as not installed, with its install command.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const { remoteHarnessBadge, remoteHarnessDescription, remoteHarnessFix } =
  await import('../../src/machine-settings')

describe('remote harness rows', () => {
  test('a broken install needs repair and offers its reinstall command', () => {
    const codex = {
      family: 'codex',
      path: '/home/me/.local/bin/codex',
      problem: 'this CLI has no complete local package',
    } as const
    expect(remoteHarnessBadge(codex)).toEqual({ label: 'Needs repair', variant: 'warning' })
    expect(remoteHarnessDescription(codex)).toBe(
      '/home/me/.local/bin/codex: this CLI has no complete local package'
    )
    expect(remoteHarnessFix(codex)).toEqual({
      label: 'Copy repair command',
      command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    })
  })

  test('a missing one is not installed and offers its install command; a working one nothing', () => {
    const missing = { family: 'gemini', path: null } as const
    expect(remoteHarnessBadge(missing)).toEqual({ label: 'Not installed', variant: 'secondary' })
    expect(remoteHarnessDescription(missing)).toBe('Not installed')
    expect(remoteHarnessFix(missing)).toEqual({
      label: 'Copy install command',
      command: 'npm install -g @google/gemini-cli@latest',
    })
    const claude = { family: 'claude', path: '/usr/bin/claude' } as const
    expect(remoteHarnessBadge(claude)).toEqual({ label: 'Installed', variant: 'success' })
    expect(remoteHarnessFix(claude)).toBeUndefined()
  })
})
