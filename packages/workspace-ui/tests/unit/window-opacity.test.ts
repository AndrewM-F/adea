import { afterEach, describe, expect, test } from 'bun:test'
import { flush } from 'solid-js'

import {
  chooseWindowGlass,
  chooseWindowOpacity,
  chooseWindowTransparency,
  normalizeWindowOpacitySnapshot,
  registerWindowOpacityService,
  reportWindowOpacity,
  windowOpacityChoiceFor,
  windowOpacitySnapshot,
  type WindowOpacityChoice,
} from '../../src/window-opacity'

const following = {
  choice: 'system',
  system: 'glassy',
  systemSource: 'omarchy',
  effective: 'glassy',
  transparency: 0.985,
  glass: 0.75,
  available: true,
} as const

afterEach(() => registerWindowOpacityService(undefined))

describe('Window Opacity report', () => {
  test('takes the shell snapshot and refuses anything malformed', () => {
    expect(normalizeWindowOpacitySnapshot(following)).toEqual(following)
    expect(normalizeWindowOpacitySnapshot({ ...following, effective: 'frosted' })).toBeUndefined()
    expect(normalizeWindowOpacitySnapshot({ ...following, available: 'yes' })).toBeUndefined()
    expect(normalizeWindowOpacitySnapshot({ ...following, systemSource: 'kde' })).toBeUndefined()
    expect(normalizeWindowOpacitySnapshot(null)).toBeUndefined()
  })

  test("a shell without the slider reports Omarchy's Transparent strength", () => {
    const { transparency: _omitted, glass: _omittedGlass, ...older } = following
    expect(normalizeWindowOpacitySnapshot(older)?.transparency).toBe(0.985)
    expect(normalizeWindowOpacitySnapshot(older)?.glass).toBe(0.75)
    expect(normalizeWindowOpacitySnapshot({ ...following, transparency: 0.2 })?.transparency).toBe(
      0.985
    )
  })

  test('picking the desktop’s own level goes back to following it', () => {
    expect(windowOpacityChoiceFor('glassy', following)).toBe('system')
    expect(windowOpacityChoiceFor('opaque', following)).toBe('opaque')
    expect(windowOpacityChoiceFor('transparent', { ...following, system: null })).toBe(
      'transparent'
    )
  })

  test('a pick shows at once and is saved', () => {
    const saved: WindowOpacityChoice[] = []
    registerWindowOpacityService({ save: (choice) => saved.push(choice) })
    reportWindowOpacity(following)
    flush()
    chooseWindowOpacity('opaque')
    flush()
    expect(windowOpacitySnapshot()).toMatchObject({ choice: 'opaque', effective: 'opaque' })
    chooseWindowOpacity('glassy')
    flush()
    expect(windowOpacitySnapshot()).toMatchObject({ choice: 'system', effective: 'glassy' })
    expect(saved).toEqual(['opaque', 'system'])
  })

  test('nothing is saved without a desktop to save to', () => {
    reportWindowOpacity(following)
    flush()
    chooseWindowOpacity('opaque')
    flush()
    expect(windowOpacitySnapshot()?.effective).toBe('glassy')
  })

  test('the Transparent slider shows at once and saves; Omarchy’s level is stored as null', () => {
    const saved: (number | null)[] = []
    registerWindowOpacityService({
      save: () => undefined,
      saveTransparency: (value) => saved.push(value),
    })
    reportWindowOpacity({ ...following, effective: 'transparent', system: 'transparent' })
    flush()
    chooseWindowTransparency(0.8)
    flush()
    expect(windowOpacitySnapshot()?.transparency).toBe(0.8)
    chooseWindowTransparency(0.985)
    chooseWindowTransparency(0.3)
    flush()
    expect(saved).toEqual([0.8, null])
    expect(windowOpacitySnapshot()?.transparency).toBe(0.985)
  })

  test('the Glass slider saves its own strength; Omarchy’s 0.75 is stored as null', () => {
    const saved: (number | null)[] = []
    registerWindowOpacityService({ save: () => undefined, saveGlass: (value) => saved.push(value) })
    reportWindowOpacity(following)
    flush()
    chooseWindowGlass(0.6)
    flush()
    expect(windowOpacitySnapshot()).toMatchObject({ glass: 0.6, transparency: 0.985 })
    chooseWindowGlass(0.75)
    chooseWindowGlass(0.1)
    flush()
    expect(saved).toEqual([0.6, null])
  })
})
