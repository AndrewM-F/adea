import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { TopBarSettings } = await import('../../src/top-bar-settings')
const {
  defaultTopBarPreferences,
  resetTopBarPreferencesCacheForTests,
  TOP_BAR_PREFERENCES_STORAGE_KEY,
  topBarPreferences,
} = await import('../../src/top-bar-preferences')

afterAll(() => GlobalRegistrator.unregister())

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  window.localStorage.removeItem(TOP_BAR_PREFERENCES_STORAGE_KEY)
  resetTopBarPreferencesCacheForTests()
})

const zoneChips = (zone: 'shown' | 'hidden') =>
  [
    ...document.querySelectorAll<HTMLElement>(`[data-top-bar-zone="${zone}"] [data-top-bar-chip]`),
  ].map((element) => element.dataset.topBarChip)

describe('TopBarSettings', () => {
  test('lists default shown and hidden actions and lets the user add, remove, reorder, and restore', () => {
    dispose = render(() => <TopBarSettings />, document.body)
    expect(zoneChips('shown')).toEqual(['resources', 'appearance', 'notifications'])
    expect(zoneChips('hidden')).toEqual(['search', 'settings', 'help'])

    // Click Remove on Appearance
    const removeAppearance = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Appearance from top bar"]'
    )!
    removeAppearance.click()
    flush()
    expect(zoneChips('shown')).toEqual(['resources', 'notifications'])
    expect(zoneChips('hidden')).toEqual(['appearance', 'search', 'settings', 'help'])
    expect(topBarPreferences().actions).toEqual(['resources', 'notifications'])

    // Click hidden Search chip to add it
    const searchChip = document.querySelector<HTMLButtonElement>('[data-top-bar-chip="search"]')!
    searchChip.click()
    flush()
    expect(zoneChips('shown')).toEqual(['resources', 'notifications', 'search'])

    // Keyboard ArrowLeft reorders Search ahead of Notifications
    const shownSearch = document.querySelector<HTMLButtonElement>('[data-top-bar-chip="search"]')!
    shownSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    flush()
    expect(zoneChips('shown')).toEqual(['resources', 'search', 'notifications'])

    // Keyboard Delete hides Resources
    const resourcesChip = document.querySelector<HTMLButtonElement>(
      '[data-top-bar-chip="resources"]'
    )!
    resourcesChip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    flush()
    expect(zoneChips('shown')).toEqual(['search', 'notifications'])

    // Restore default brings back the original order
    const restore = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Restore default'
    )!
    restore.click()
    flush()
    expect(zoneChips('shown')).toEqual([...defaultTopBarPreferences.actions])
    expect(zoneChips('hidden')).toEqual(['search', 'settings', 'help'])
  })

  test('toggles Back and forward navigation visibility', () => {
    dispose = render(() => <TopBarSettings />, document.body)
    expect(topBarPreferences().showNavigation).toBe(true)
    const toggle = document.querySelector<HTMLElement>('[aria-label="Back and forward"]')!
    toggle.click()
    flush()
    expect(topBarPreferences().showNavigation).toBe(false)
  })
})
