import { expect, test } from 'bun:test'

import {
  canMorphAppearancePanel,
  finishEnterAnimations,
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

test('the panel’s restarted enter motion ends where the panel already is', () => {
  const finished: string[] = []
  const animation = (name: string, endTime: number) => ({
    effect: { getComputedTiming: () => ({ endTime }) },
    finish: () => finished.push(name),
  })
  const panel = {
    getAnimations: (options?: { subtree?: boolean }) => {
      expect(options).toEqual({ subtree: true })
      return [animation('slide-in', 200), animation('spinner', Number.POSITIVE_INFINITY)]
    },
  } as unknown as Element
  finishEnterAnimations(panel)
  // A looping spinner inside the panel is left alone: it has no last frame.
  expect(finished).toEqual(['slide-in'])
})
