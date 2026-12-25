/*
 * The App Library's selection decisions, composed.
 *
 * The App Library is where the workspace's destinations live when the rail
 * cannot show them. Two interactions matter and are only reachable through the
 * navigation component: a REPEATED selection, and an INTERRUPTED one.
 *
 * - A repeated selection is idempotent: recording the same change again, or
 *   asking again for the destination that is already open, moves nowhere.
 * - An interrupted selection is not a navigation: while the App Library is
 *   open, the user has not chosen a destination yet, so recording a change must
 *   not dismiss the library before they do — and enabling the first app again
 *   leaves the library reachable rather than stranding the workspace.
 *
 * The rail preferences are the real persisted record, and the destination
 * resolution is the real one; only the profile storage is mocked.
 */
import { describe, expect, test } from 'bun:test'

import {
  appLibraryNavigationForPreferenceChange,
  appLibraryNavigationForRecovery,
  appLibraryNavigationForRequestedView,
  awaitsInstalledApp,
  devSessionNavigation,
  taskLinkApp,
} from '../src/lib/app-library-navigation'
import {
  defaultRailPreferences,
  readRailPreferences,
  writeRailPreferences,
} from '@adea-ai/workspace-ui/rail-preferences'
import { setWorkspaceAppEnabled } from '@adea-ai/workspace-ui/workspace-apps'
import { registerBuiltInApps } from '@adea-ai/apps/registry'

// The shell registers the built-in apps at start; these rules read them from the same registry.
registerBuiltInApps()

/** The profile-local storage the App Library record is written into. */
function profileStorage(bytes: Map<string, string> = new Map()) {
  return {
    bytes,
    storage: {
      getItem: (key: string) => bytes.get(key) ?? null,
      setItem: (key: string, value: string) => void bytes.set(key, value),
    },
  }
}

describe('App Library selection', () => {
  test('a repeated selection moves nowhere', () => {
    const preferences = defaultRailPreferences
    const first = appLibraryNavigationForRequestedView({
      preferences,
      requestedAppId: 'agent',
    })
    const second = appLibraryNavigationForRequestedView({
      preferences,
      requestedAppId: 'agent',
    })
    expect(first).toEqual({ kind: 'stay' })
    expect(second).toEqual(first)
  })

  test('recording the same change twice is idempotent', () => {
    const { storage } = profileStorage()
    const changed = setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false)

    writeRailPreferences(storage, changed)
    const afterFirst = readRailPreferences(storage)
    writeRailPreferences(storage, changed)
    const afterSecond = readRailPreferences(storage)

    expect(afterFirst).toEqual(afterSecond)
    expect(afterFirst.hidden).toEqual(['dev'])
  })

  test('an interrupted selection does not dismiss the App Library', () => {
    // The user hides the destination they are on, from the library itself.
    const changed = setWorkspaceAppEnabled(defaultRailPreferences, 'agent', false)

    // The library is open and the user has not chosen a destination yet.
    const navigation = appLibraryNavigationForPreferenceChange({
      preferences: changed,
      requestedAppId: 'agent',
      libraryOpen: true,
    })

    expect(navigation).toEqual({ kind: 'stay' })
    // Without the library open, the same change moves to the destination that
    // now resolves.
    expect(
      appLibraryNavigationForPreferenceChange({
        preferences: changed,
        requestedAppId: 'agent',
        libraryOpen: false,
      })
    ).toEqual({ kind: 'open-app', appId: 'dev', replace: true })
  })

  test('an interrupted selection still leaves a reachable destination', () => {
    // Every destination disabled: the App Library is the recovery destination.
    let preferences = setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false)
    preferences = setWorkspaceAppEnabled(preferences, 'agent', false)
    expect(
      appLibraryNavigationForRecovery({ preferences, requestedAppId: 'agent', libraryOpen: true })
    ).toEqual({ kind: 'stay' })
    expect(
      appLibraryNavigationForRecovery({ preferences, requestedAppId: 'agent', libraryOpen: false })
    ).toEqual({ kind: 'open-library', replace: true })

    // Enabling the first app again makes the request resolvable, and the
    // library is still where the user is.
    const restored = setWorkspaceAppEnabled(preferences, 'agent', true)
    expect(
      appLibraryNavigationForRecovery({
        preferences: restored,
        requestedAppId: 'agent',
        libraryOpen: true,
      })
    ).toEqual({ kind: 'stay' })
    expect(
      appLibraryNavigationForRequestedView({ preferences: restored, requestedAppId: 'agent' })
    ).toEqual({ kind: 'stay' })
  })

  test('a request for a destination that is not in the rail opens the App Library', () => {
    const withoutKanban = setWorkspaceAppEnabled(defaultRailPreferences, 'kanban', false)

    expect(
      appLibraryNavigationForRequestedView({
        preferences: withoutKanban,
        requestedAppId: 'kanban',
      })
    ).toEqual({ kind: 'open-library', replace: false })
  })

  test('a recorded change that hides the open destination moves to the one that resolves', () => {
    const changed = setWorkspaceAppEnabled(defaultRailPreferences, 'agent', false)

    const navigation = appLibraryNavigationForPreferenceChange({
      preferences: changed,
      requestedAppId: 'agent',
      libraryOpen: false,
    })

    expect(navigation).toEqual({ kind: 'open-app', appId: 'dev', replace: true })
  })

  test('the recovery pass rewrites a destination that no longer matches the request', () => {
    const changed = setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false)

    expect(
      appLibraryNavigationForRecovery({
        preferences: changed,
        requestedAppId: 'dev',
        libraryOpen: false,
      })
    ).toEqual({ kind: 'open-app', appId: 'agent', replace: true })
    expect(
      appLibraryNavigationForRecovery({
        preferences: changed,
        requestedAppId: 'agent',
        libraryOpen: false,
      })
    ).toEqual({ kind: 'stay' })
  })
})

describe('opening on an installed app', () => {
  const on = { ...defaultRailPreferences, order: ['agent', 'dev', 'dev.example.notes'] }
  const request = { preferences: on, requestedAppId: 'dev.example.notes', libraryOpen: false }

  test('waits for the app while the apps load, then falls back if it never came', () => {
    expect(appLibraryNavigationForRecovery({ ...request, starting: true })).toEqual({
      kind: 'stay',
    })
    expect(appLibraryNavigationForRecovery({ ...request, starting: false })).toEqual({
      kind: 'open-app',
      appId: 'agent',
      replace: true,
    })
  })

  test('waits for nothing the rail does not have on', () => {
    const awaits = (preferences: typeof on, requestedAppId: string) =>
      awaitsInstalledApp({ preferences, requestedAppId, starting: true })
    expect(awaits(on, 'dev.example.notes')).toBe(true)
    expect(awaits({ ...on, hidden: ['dev.example.notes'] }, 'dev.example.notes')).toBe(false)
    expect(awaits(on, 'dev.example.other')).toBe(false)
    expect(awaits(on, 'agent')).toBe(false)
  })
})

describe('opening a Dev session from another surface', () => {
  const withDev = defaultRailPreferences

  test('leaves the page that covers the Dev view', () => {
    // Home opened from the Dev view keeps `view=dev` under it: the Dev view is not on screen.
    expect(
      devSessionNavigation({ preferences: withDev, requestedAppId: 'dev', covered: true })
    ).toBe('navigate')
    expect(
      devSessionNavigation({ preferences: withDev, requestedAppId: 'dev', covered: false })
    ).toBe('stay')
    expect(
      devSessionNavigation({ preferences: withDev, requestedAppId: 'agent', covered: false })
    ).toBe('navigate')
  })

  test('offers Dev in the App Library while it is off the rail', () => {
    const preferences = setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false)
    expect(devSessionNavigation({ preferences, requestedAppId: 'agent', covered: true })).toBe(
      'open-library'
    )
  })
})

describe('opening a task from Home', () => {
  test('a new workspace, with Kanban off the rail, opens it in Agent view', () => {
    const app = taskLinkApp(defaultRailPreferences)
    expect(app).toBe('agent')
    // An app that is off is recovered to another one, and the link to the task is dropped with it.
    expect(
      appLibraryNavigationForRecovery({
        preferences: defaultRailPreferences,
        requestedAppId: app!,
        libraryOpen: false,
      })
    ).toEqual({ kind: 'stay' })
  })

  test('Kanban opens it once it is on the rail, and the App Library with both off', () => {
    expect(taskLinkApp(setWorkspaceAppEnabled(defaultRailPreferences, 'kanban', true))).toBe(
      'kanban'
    )
    expect(
      taskLinkApp(setWorkspaceAppEnabled(defaultRailPreferences, 'agent', false))
    ).toBeUndefined()
  })
})
