import { expect, test } from 'bun:test'

import {
  canMorphAppearancePanel,
  morphSettingsIntoAppearancePanel,
} from '../src/lib/appearance-panel-morph'

const target = (options: { transitions: boolean; reducedMotion: boolean }) =>
  ({
    document: (options.transitions
      ? { startViewTransition: () => ({ finished: Promise.resolve() }) }
      : {}) as Document,
    matchMedia: () => ({ matches: options.reducedMotion }) as MediaQueryList,
  }) satisfies Parameters<typeof canMorphAppearancePanel>[0]

test('the hand-over animates only with view transitions and without reduced motion', () => {
  expect(canMorphAppearancePanel(target({ transitions: true, reducedMotion: false }))).toBe(true)
  expect(canMorphAppearancePanel(target({ transitions: true, reducedMotion: true }))).toBe(false)
  expect(canMorphAppearancePanel(target({ transitions: false, reducedMotion: false }))).toBe(false)
})

test('with no Settings dialog on screen the hand-over still happens, exactly once', () => {
  let handed = 0
  morphSettingsIntoAppearancePanel(() => handed++)
  expect(handed).toBe(1)
})
