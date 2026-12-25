import { describe, expect, test } from 'bun:test'

import { createBrowserSettingsProvider, normalizeWorkspacePreferences } from '../../src/preferences'

describe('workspace preferences boundary', () => {
  test('two browser tabs that change different settings keep both', async () => {
    const values = new Map<string, string>()
    const provider = createBrowserSettingsProvider({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    })
    // Settings sends what changed where the provider takes it, else everything it read.
    const tab = async () => {
      const shown = await provider.load()
      return (change: Partial<typeof shown>) =>
        provider.update ? provider.update(change) : provider.save({ ...shown, ...change })
    }
    const [first, second] = [await tab(), await tab()]
    await first({ notifyFinished: false })
    const stored = await second({ notifyErrors: false })
    expect(stored).toMatchObject({ notifyFinished: false, notifyErrors: false })
    expect(await provider.load()).toEqual(stored)
  })

  test('normalizes untrusted persisted values to the supported M2 shape', () => {
    expect(
      normalizeWorkspacePreferences({
        appIcon: 'violet',
        dictationLocale: ' en-US ',
        notifyApprovals: false,
        notifyFinished: 'yes',
        // Removed: an old saved choice is dropped, whatever it was.
        privateNotificationPreviews: true,
        windowOpacity: 'glassy',
        windowTransparency: 0.9,
        windowGlass: 0.6,
        secret: 'must-not-survive',
      })
    ).toEqual({
      appIcon: 'violet',
      dictationLocale: 'en-US',
      notifyFinished: true,
      notifyApprovals: false,
      notifyInput: true,
      notifyErrors: true,
      notificationSound: true,
      completionSound: 'chime',
      quietHours: { enabled: false, from: '22:00', to: '07:00', timeZone: '' },
      agentNotifications: {},
      windowOpacity: 'glassy',
      windowTransparency: 0.9,
      windowGlass: 0.6,
      worktrees: 'auto',
      executionMode: null,
      resumeAfterLimitReset: false,
      worktreeCopyEnv: true,
      worktreeLocation: 'project',
      worktreeFolder: '',
      sandboxSource: 'clone',
      sandboxHarnesses: ['claude-code', 'codex'],
      version: 1,
    })
  })

  test('round trips through the typed provider without runtime credentials', async () => {
    const values = new Map<string, string>()
    const provider = createBrowserSettingsProvider({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    })
    const saved = await provider.save({
      appIcon: 'black',
      dictationLocale: 'es-PR',
      notifyFinished: false,
      notifyApprovals: true,
      notifyInput: true,
      notifyErrors: false,
      notificationSound: false,
      completionSound: 'bell',
      windowOpacity: 'opaque',
      windowTransparency: null,
      windowGlass: null,
      worktrees: 'off',
      executionMode: 'local',
      worktreeCopyEnv: false,
      worktreeLocation: 'custom',
      worktreeFolder: '/Users/x/Worktrees',
      sandboxSource: 'worktree',
      sandboxHarnesses: ['codex'],
      version: 1,
    })
    expect(await provider.load()).toEqual(saved)
    expect([...values.values()].join('')).not.toContain('credential')
  })

  test('a setting changed in one window keeps what another window changed since', async () => {
    const values = new Map<string, string>()
    const provider = createBrowserSettingsProvider({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    })
    await provider.update!({ dictationLocale: 'es-PR' })
    // Settings shown elsewhere before that saves its own change only.
    await provider.update!({ worktrees: 'off' })
    expect(await provider.load()).toMatchObject({ dictationLocale: 'es-PR', worktrees: 'off' })
  })

  test('settings that do not read are kept beside the ones that replace them', async () => {
    const key = 'adea:workspace-preferences:v1'
    const values = new Map([[key, '{"dictationLocale":"es-PR","quietHo']])
    const provider = createBrowserSettingsProvider({
      getItem: (name) => values.get(name) ?? null,
      setItem: (name, value) => void values.set(name, value),
    })
    await provider.save({ ...(await provider.load()), worktrees: 'off' })
    expect(await provider.load()).toMatchObject({ worktrees: 'off' })
    expect(values.get(`${key}:quarantine:v1`)).toBe('{"dictationLocale":"es-PR","quietHo')
  })

  test('sandbox code and agents keep known values and drop anything else', () => {
    expect(normalizeWorkspacePreferences({ sandboxSource: 'folder' }).sandboxSource).toBe('folder')
    expect(normalizeWorkspacePreferences({ sandboxSource: 'tmux' }).sandboxSource).toBe('clone')
    expect(
      normalizeWorkspacePreferences({ sandboxHarnesses: ['pi', 'nope', 'pi', 'codex'] })
        .sandboxHarnesses
    ).toEqual(['pi', 'codex'])
    expect(normalizeWorkspacePreferences({}).sandboxHarnesses).toEqual(['claude-code', 'codex'])
    expect(normalizeWorkspacePreferences({ sandboxHarnesses: [] }).sandboxHarnesses).toEqual([])
  })

  test('keeps an explicit desktop launch preference and ignores unrecognized values', () => {
    expect(normalizeWorkspacePreferences({ desktopClientOnly: true }).desktopClientOnly).toBe(true)
    expect(normalizeWorkspacePreferences({ desktopClientOnly: false }).desktopClientOnly).toBe(
      false
    )
    expect(
      normalizeWorkspacePreferences({ desktopClientOnly: 'true' }).desktopClientOnly
    ).toBeUndefined()
  })

  test('Pi Roam is off until it is turned on, and an unknown value stays off', () => {
    expect(normalizeWorkspacePreferences({}).roamRuntime).toBeUndefined()
    expect(normalizeWorkspacePreferences({ roamRuntime: 'true' }).roamRuntime).toBeUndefined()
    expect(normalizeWorkspacePreferences({ roamRuntime: true }).roamRuntime).toBe(true)
    expect(normalizeWorkspacePreferences({ roamRuntime: false }).roamRuntime).toBe(false)
  })

  test('the execution mode keeps a known mode and drops anything else (adea#325)', () => {
    expect(normalizeWorkspacePreferences({ executionMode: 'worktree' }).executionMode).toBe(
      'worktree'
    )
    for (const executionMode of [undefined, null, 'remote', 'on', 3])
      expect(normalizeWorkspacePreferences({ executionMode }).executionMode).toBeNull()
  })

  test('the legacy Worktrees switch keeps auto, on and off and reads anything else as auto (adea#336)', () => {
    for (const worktrees of ['auto', 'on', 'off'] as const)
      expect(normalizeWorkspacePreferences({ worktrees }).worktrees).toBe(worktrees)
    for (const worktrees of [undefined, null, true, false, 'ON', 'yes', 1])
      expect(normalizeWorkspacePreferences({ worktrees }).worktrees).toBe('auto')
    // A stored mode never changes the legacy value it is read with; both are kept as stored.
    expect(
      normalizeWorkspacePreferences({ worktrees: 'on', executionMode: 'local' })
    ).toMatchObject({ worktrees: 'on', executionMode: 'local' })
  })

  test('an unknown or missing app icon falls back to the white default', () => {
    for (const appIcon of [undefined, 'green', 'WHITE', 3, null])
      expect(normalizeWorkspacePreferences({ appIcon }).appIcon).toBe('white')
    expect(normalizeWorkspacePreferences(null).appIcon).toBe('white')
  })

  test('a worktree folder saved before the location dropdown reads as a custom location', () => {
    expect(normalizeWorkspacePreferences({ worktreeFolder: '/Users/x/Trees' })).toMatchObject({
      worktreeLocation: 'custom',
      worktreeFolder: '/Users/x/Trees',
    })
    expect(normalizeWorkspacePreferences({ worktreeLocation: 'home' })).toMatchObject({
      worktreeLocation: 'home',
      worktreeFolder: '',
    })
    // Custom with no folder, or a relative one, falls back to the project default.
    // A Windows network folder.
    const share = { worktreeLocation: 'custom', worktreeFolder: '\\\\nas\\dev\\trees' }
    expect(normalizeWorkspacePreferences(share)).toMatchObject(share)
    expect(
      normalizeWorkspacePreferences({ worktreeLocation: 'custom', worktreeFolder: 'trees' })
    ).toMatchObject({ worktreeLocation: 'project', worktreeFolder: '' })
  })

  // The runtime approves a folder on a Windows share; dropping it here put worktrees in the project.
  test('a worktree folder on a Windows drive or share is kept', () => {
    for (const worktreeFolder of ['D:\\Trees', '\\\\server\\share\\Trees'])
      expect(
        normalizeWorkspacePreferences({ worktreeLocation: 'custom', worktreeFolder })
      ).toMatchObject({ worktreeLocation: 'custom', worktreeFolder })
    expect(
      normalizeWorkspacePreferences({ worktreeLocation: 'custom', worktreeFolder: '\\Trees' })
    ).toMatchObject({ worktreeLocation: 'project', worktreeFolder: '' })
  })

  test('a window on an older version keeps what a newer one saved', async () => {
    const key = 'adea:workspace-preferences:v1'
    const saved = new Map([
      [key, JSON.stringify({ later: { on: true }, executionMode: 'orbit', worktrees: 'off' })],
    ])
    const provider = createBrowserSettingsProvider({
      getItem: (name) => saved.get(name) ?? null,
      setItem: (name, value) => void saved.set(name, value),
    })
    expect(await provider.update({ worktrees: 'on' })).toMatchObject({ worktrees: 'on' })
    expect(JSON.parse(saved.get(key)!)).toMatchObject({
      later: { on: true },
      executionMode: 'orbit',
      worktrees: 'on',
    })
    await provider.update({ executionMode: 'local' })
    expect(JSON.parse(saved.get(key)!)).toMatchObject({
      later: { on: true },
      executionMode: 'local',
      worktrees: 'on',
    })
  })
})
