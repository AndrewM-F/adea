import { afterEach, describe, expect, test } from 'bun:test'

import { desktopCortanaAddOn } from '../src/lib/desktop-cortana-add-on'

type Call = { cmd: string; args?: Record<string, unknown> }

function installBridge(answer: (call: Call) => unknown): Call[] {
  const calls: Call[] = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      async invoke(cmd: string, args?: Record<string, unknown>) {
        calls.push({ cmd, ...(args ? { args } : {}) })
        const value = answer({ cmd, ...(args ? { args } : {}) })
        if (value instanceof Error) throw value
        return value
      },
      async listen() {
        return () => {}
      },
    },
  }
  return calls
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

const RELEASE = { tag: 'v1.2.3', version: '1.2.3', requestedPermissions: ['context-read'] }
const MAPPING = { projectId: null, suggestedProjectId: 'adea-1a2b3c4d' }

describe('desktop Cortana add-on bridge', () => {
  test('sends each lifecycle step to its shell command with exact arguments', async () => {
    const calls = installBridge(({ cmd }) =>
      cmd === 'cortana_add_on_state'
        ? { active: false, availability: 'installed', releaseKeyPublished: true, version: '1.2.2' }
        : cmd === 'cortana_add_on_review'
          ? RELEASE
          : cmd === 'cortana_add_on_mapping'
            ? MAPPING
            : cmd === 'desktop_folder_pick'
              ? { paths: ['/Users/me/Backups'] }
              : cmd === 'cortana_add_on_uninstall'
                ? { exportedTo: null, residue: [] }
                : null
    )
    expect(await desktopCortanaAddOn.state()).toEqual({
      availability: 'installed',
      releaseKeyPublished: true,
      version: '1.2.2',
    })
    expect(await desktopCortanaAddOn.review()).toEqual(RELEASE)
    await desktopCortanaAddOn.install(RELEASE, ['context-read'])
    await desktopCortanaAddOn.update(RELEASE, ['context-read'])
    expect(await desktopCortanaAddOn.mapping()).toEqual(MAPPING)
    await desktopCortanaAddOn.activate('work-notes')
    await desktopCortanaAddOn.deactivate()
    expect(await desktopCortanaAddOn.pickExportFolder()).toBe('/Users/me/Backups')
    await desktopCortanaAddOn.uninstall('/Users/me/Backups')
    await desktopCortanaAddOn.uninstall(null)
    expect(calls).toEqual([
      { cmd: 'cortana_add_on_state' },
      { cmd: 'cortana_add_on_review' },
      {
        cmd: 'cortana_add_on_install',
        args: { tag: 'v1.2.3', approvedPermissions: ['context-read'] },
      },
      {
        cmd: 'cortana_add_on_update',
        args: { tag: 'v1.2.3', approvedPermissions: ['context-read'] },
      },
      { cmd: 'cortana_add_on_mapping' },
      // Only the project crosses the bridge; the shell derives the rest of the binding.
      { cmd: 'cortana_add_on_activate', args: { projectId: 'work-notes' } },
      { cmd: 'cortana_add_on_deactivate' },
      { cmd: 'desktop_folder_pick' },
      {
        cmd: 'cortana_add_on_uninstall',
        args: { offerMemoryExport: true, exportDestination: '/Users/me/Backups' },
      },
      { cmd: 'cortana_add_on_uninstall', args: { offerMemoryExport: false } },
    ])
  })

  test('a shell with no add-on for this window reads as unavailable; refusals keep their code', async () => {
    installBridge(({ cmd }) =>
      cmd === 'cortana_add_on_state'
        ? { active: false, availability: 'unavailable', releaseKeyPublished: false }
        : new Error('untrusted_key')
    )
    await expect(desktopCortanaAddOn.state()).rejects.toThrow('cortana_add_on_unavailable')
    await expect(desktopCortanaAddOn.review()).rejects.toThrow('untrusted_key')
  })
})
