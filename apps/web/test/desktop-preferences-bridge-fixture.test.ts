import { describe, expect, test } from 'bun:test'
import { createDesktopPreferencesBridgeFixture } from './desktop-preferences-bridge-fixture'

describe('desktop preferences bridge fixture', () => {
  test('models compare-save conflicts, committed revisions and fences', async () => {
    const bridge = createDesktopPreferencesBridgeFixture()
    const initial = (await bridge.invoke('desktop_preferences_snapshot')) as {
      revision: string
      preferences: unknown
    }
    expect(initial.revision).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(initial.preferences).toBeNull()

    const stale = await bridge.invoke('desktop_preferences_compare_save', {
      revision: '00000000-0000-4000-8000-000000000002',
      preferences: { notifyErrors: false },
    })
    expect(stale).toEqual({ updated: false, revision: initial.revision })

    const preferences = { notifyErrors: false }
    const saved = (await bridge.invoke('desktop_preferences_compare_save', {
      revision: initial.revision,
      preferences,
    })) as { updated: boolean; revision: string }
    expect(saved.updated).toBe(true)
    expect(saved.revision).not.toBe(initial.revision)

    const fenced = (await bridge.invoke('desktop_preferences_fence')) as {
      revision: string
      preferences: unknown
    }
    expect(fenced.revision).not.toBe(saved.revision)
    expect(fenced.preferences).toEqual(preferences)
    await expect(
      bridge.invoke('desktop_preferences_save', { preferences: { notifyErrors: true } })
    ).rejects.toThrow('Unexpected desktop preferences command')
  })

  test('applies injected failures only to current compare-saves and rejects unsupported commands', async () => {
    let attempts = 0
    const bridge = createDesktopPreferencesBridgeFixture({
      beforeCompareSave() {
        attempts += 1
        throw new Error('fixture write failure')
      },
    })
    const initial = (await bridge.invoke('desktop_preferences_snapshot')) as {
      revision: string
    }

    const stale = await bridge.invoke('desktop_preferences_compare_save', {
      revision: '00000000-0000-4000-8000-000000000002',
      preferences: { notifyErrors: false },
    })
    expect(stale).toEqual({ updated: false, revision: initial.revision })
    expect(attempts).toBe(0)

    await expect(
      bridge.invoke('desktop_preferences_compare_save', {
        revision: initial.revision,
        preferences: { notifyErrors: false },
      })
    ).rejects.toThrow('fixture write failure')
    expect(attempts).toBe(1)
    const fenced = (await bridge.invoke('desktop_preferences_fence')) as {
      revision: string
      preferences: unknown
    }
    expect(fenced.revision).not.toBe(initial.revision)
    expect(fenced.preferences).toBeNull()
    await expect(bridge.invoke('unsupported_preferences_command')).rejects.toThrow(
      'Unexpected desktop preferences command'
    )
  })
})
