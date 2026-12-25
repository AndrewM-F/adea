/*
 * Fresh-install desktop app flows.
 *
 * Three surfaces a fresh install exercises before any account exists:
 *
 * - the folder picker at the OS boundary: the renderer asks the shell for a
 *   native folder and the typed path stays the fallback whenever the shell
 *   cannot answer;
 * - the runtime detection that decides whether the desktop-only surfaces are
 *   offered at all;
 * - the App Library preference persistence a fresh profile starts from, and
 *   what the recorded preferences mean for the destinations that resolve.
 *
 * The OS boundary is mocked: the shell is the injected `window.__adeaDesktop`
 * bridge, and the App Library record is the profile-local storage the renderer
 * owns. No native app, no keychain prompt, no browser and no account are
 * involved.
 */
import { afterEach, describe, expect, test } from 'bun:test'

import {
  defaultRailPreferences,
  readRailPreferences,
  writeRailPreferences,
} from '@adea-ai/workspace-ui/rail-preferences'
import {
  enabledWorkspaceApps,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
} from '@adea-ai/workspace-ui/workspace-apps'
import { registerBuiltInApps } from '@adea-ai/apps/registry'

import {
  FILE_CHOOSER_BUSY,
  FILE_CHOOSER_MISSING,
  FOLDER_CHOOSER_MISSING,
  isDesktopRuntime,
  listenFileChooserBusy,
  pickDesktopFiles,
  pickDesktopFolder,
  type DesktopShell,
} from '../src/lib/desktop-bridge'

// The shell registers the built-in apps at start; these rules read them from the same registry.
registerBuiltInApps()

const originalWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
})

/** The shell bridge, as the desktop shell injects it before the client boots. */
function installShell(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const commands: string[] = []
  const bridge = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      commands.push(cmd)
      return invoke(cmd, args)
    },
    listen: async () => () => undefined,
  } as unknown as DesktopShell
  ;(globalThis as { window?: unknown }).window = { __adeaDesktop: bridge }
  return { commands }
}

/** A window without a shell bridge: the web lane, or a shell that has not injected one. */
function installWindowWithoutShell() {
  ;(globalThis as { window?: unknown }).window = {}
}

/** No window at all: a server-rendered surface. */
function installNoWindow() {
  ;(globalThis as { window?: unknown }).window = undefined
}

/** The profile-local storage a renderer owns, as a byte map the App Library writes into. */
function profileStorage(bytes: Map<string, string> = new Map()) {
  return {
    bytes,
    storage: {
      getItem: (key: string) => bytes.get(key) ?? null,
      setItem: (key: string, value: string) => void bytes.set(key, value),
    },
  }
}

describe('desktop file pick for the terminal agent toolbar', () => {
  test('picked files come back as absolute paths, and a missing shell picks nothing', async () => {
    installShell(async () => ({ paths: ['/Users/me/a.png', 'relative', 42] }))
    expect(await pickDesktopFiles()).toEqual(['/Users/me/a.png'])
    installShell(async () => {
      throw new Error('unknown command: desktop_file_pick')
    })
    expect(await pickDesktopFiles()).toEqual([])
  })

  // #336 omarchy: "+" did nothing on a desktop with no chooser, and opened in the home folder.
  test('the pick starts in the folder asked for, and no chooser says what to install', async () => {
    const asked: unknown[] = []
    installShell(async (_cmd, args) => {
      asked.push(args)
      return { paths: [], chooserMissing: true }
    })
    await expect(pickDesktopFiles({ startingFolder: '/srv/app' })).rejects.toThrow(
      FILE_CHOOSER_MISSING
    )
    expect(asked).toEqual([{ startingFolder: '/srv/app' }])
    expect(FILE_CHOOSER_MISSING).toContain('zenity')
  })

  test('another open file dialog is named, for the toolbar and for a page that asked', async () => {
    installShell(async () => ({ paths: [], chooserBusy: true }))
    await expect(pickDesktopFiles()).rejects.toThrow(FILE_CHOOSER_BUSY)

    let announce: ((payload: unknown) => void) | undefined
    const bridge = {
      invoke: async () => null,
      listen: async (event: string, handler: (payload: unknown) => void) => {
        if (event === 'desktop-file-picker-busy') announce = handler
        return () => undefined
      },
    } as unknown as DesktopShell
    ;(globalThis as { window?: unknown }).window = { __adeaDesktop: bridge }
    const said: string[] = []
    await listenFileChooserBusy((message) => said.push(message))
    announce?.({ payload: null })
    expect(said).toEqual([FILE_CHOOSER_BUSY])
  })
})

describe('desktop folder flow', () => {
  test('a picked folder reaches the flow through the native picker command', async () => {
    const { commands } = installShell(async () => ({
      paths: ['/Users/me/Developer/project'],
    }))

    expect(await pickDesktopFolder()).toBe('/Users/me/Developer/project')
    expect(commands).toEqual(['desktop_folder_pick'])
  })

  test('the shell disables multiple selection, so the renderer takes the first path', async () => {
    installShell(async () => ({ paths: ['/first', '/second'] }))

    expect(await pickDesktopFolder()).toBe('/first')
  })

  test('a cancelled pick resolves null and leaves the typed path as the fallback', async () => {
    installShell(async () => ({ paths: [] }))

    expect(await pickDesktopFolder()).toBeNull()
  })

  // Open folder… did nothing on a Linux desktop with no zenity, kdialog or GTK.
  test('no file chooser says what to install instead of doing nothing', async () => {
    installShell(async () => ({ paths: [], chooserMissing: true }))
    const said: string[] = []

    expect(
      await pickDesktopFolder({ onChooserMissing: (message) => said.push(message) })
    ).toBeNull()
    expect(said).toEqual([FOLDER_CHOOSER_MISSING])
    expect(FOLDER_CHOOSER_MISSING).toContain('zenity')
  })

  // Settings shows its path field then; null reads as a cancel, and the pick seemed to do nothing.
  test('a caller with a path field can tell a picker that cannot open from a cancel', async () => {
    installShell(async () => ({ paths: [], chooserMissing: true }))
    await expect(pickDesktopFolder({ orThrow: true })).rejects.toThrow('folder_picker_unavailable')
    installShell(async () => {
      throw new Error('folder_picker_unavailable')
    })
    await expect(pickDesktopFolder({ orThrow: true })).rejects.toThrow('folder_picker_unavailable')
    installShell(async () => ({ paths: [] }))
    expect(await pickDesktopFolder({ orThrow: true })).toBeNull()
  })

  test('a shell without a native picker resolves null', async () => {
    installShell(async () => {
      throw new Error('folder_picker_unavailable')
    })

    expect(await pickDesktopFolder()).toBeNull()
  })

  test('a shell that predates the command resolves null', async () => {
    installShell(async () => {
      throw new Error('unknown command: desktop_folder_pick')
    })

    expect(await pickDesktopFolder()).toBeNull()
  })

  test('an empty or non-string path resolves null', async () => {
    installShell(async () => ({ paths: [''] }))
    expect(await pickDesktopFolder()).toBeNull()

    installShell(async () => ({ paths: [42] }))
    expect(await pickDesktopFolder()).toBeNull()
  })

  test('a missing shell bridge resolves null instead of rejecting', async () => {
    // The picker is documented to resolve null whenever the shell cannot answer, so
    // the typed path stays the fallback. A shell whose bridge has not been injected
    // yet is that case: it must fail closed, not reject into the flow.
    installWindowWithoutShell()
    expect(await pickDesktopFolder()).toBeNull()

    installNoWindow()
    expect(await pickDesktopFolder()).toBeNull()
  })
})

describe('desktop runtime detection', () => {
  test('the desktop surfaces are offered only when the shell bridge is injected', () => {
    installShell(async () => ({}))
    expect(isDesktopRuntime()).toBe(true)

    installWindowWithoutShell()
    expect(isDesktopRuntime()).toBe(false)

    installNoWindow()
    expect(isDesktopRuntime()).toBe(false)
  })
})

describe('fresh-install App Library preference persistence', () => {
  test('a fresh profile has no record and resolves the default destinations', () => {
    const { storage } = profileStorage()

    const preferences = readRailPreferences(storage)

    expect(preferences).toEqual(defaultRailPreferences)
    expect(enabledWorkspaceApps(preferences).map((app) => app.id)).toEqual(['agent', 'dev'])
    // A destination the profile never enabled resolves to the default surface
    // instead of leaving the App Library without a destination.
    expect(resolveWorkspaceApp(preferences, 'agent')?.id).toBe('agent')
    expect(resolveWorkspaceApp(preferences, 'kanban')?.id).toBe('agent')
  })

  test('a profile without any storage degrades to the default destinations', () => {
    expect(readRailPreferences(undefined)).toEqual(defaultRailPreferences)
    expect(resolveWorkspaceApp(readRailPreferences(undefined), 'dev')?.id).toBe('dev')
  })

  test('the recorded preferences survive a relaunch and decide the destinations', () => {
    const { bytes, storage } = profileStorage()

    writeRailPreferences(storage, setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false))

    // A relaunch: a new profile over the same persisted bytes.
    const relaunched = profileStorage(bytes)
    const preferences = readRailPreferences(relaunched.storage)

    expect(preferences.hidden).toEqual(['dev'])
    expect(enabledWorkspaceApps(preferences).map((app) => app.id)).toEqual(['agent'])
    // The hidden destination is still reachable through the App Library: the request
    // resolves to an enabled surface instead of leaving the flow without one.
    expect(resolveWorkspaceApp(preferences, 'dev')?.id).toBe('agent')
    expect(resolveWorkspaceApp(preferences, 'agent')?.id).toBe('agent')
  })

  test('a profile whose storage is denied keeps the default destinations', () => {
    const denied = {
      getItem: () => {
        throw new Error('storage denied')
      },
      setItem: () => {
        throw new Error('storage denied')
      },
    }

    expect(readRailPreferences(denied)).toEqual(defaultRailPreferences)
    expect(() => writeRailPreferences(denied, defaultRailPreferences)).not.toThrow()
    expect(resolveWorkspaceApp(defaultRailPreferences, 'agent')?.id).toBe('agent')
  })
})
