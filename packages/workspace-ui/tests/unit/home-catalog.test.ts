import { expect, test } from 'bun:test'
import { homeCatalog, homeCatalogFor } from '../../src/home-catalog'

test('each theme reuses a frozen list in catalog order, default first', () => {
  for (const theme of ['dark', 'light'] as const) {
    const scenes = homeCatalogFor(theme)
    expect(scenes).toEqual(homeCatalog.filter((entry) => entry.theme === theme))
    expect(scenes[0]?.id).toBe(theme === 'dark' ? 'rainy-studio' : 'koi-garden')
    expect(Object.isFrozen(scenes)).toBe(true)
    expect(homeCatalogFor(theme)).toBe(scenes)
  }
})
