import { describe, expect, test } from 'bun:test'

import {
  appIconLabels,
  appIconSrc,
  appIconVariants,
  defaultAppIcon,
  isAppIconVariant,
} from '../src/lib/app-icon'

describe('app icon colourways', () => {
  test('the default is one of the colourways and every colourway has a label', () => {
    expect(appIconVariants).toContain(defaultAppIcon)
    expect(Object.keys(appIconLabels).toSorted()).toEqual(appIconVariants.toSorted())
  })

  test('the guard accepts exactly the listed colourways', () => {
    for (const variant of appIconVariants) expect(isAppIconVariant(variant)).toBe(true)
    for (const value of ['', 'White', 'blue', 1, null, undefined, {}]) {
      expect(isAppIconVariant(value)).toBe(false)
    }
  })

  test('each colourway is served from public/brand', () => {
    expect(appIconSrc('violet')).toBe('/brand/adea-icon-violet.png')
  })
})
