import { afterEach, describe, expect, test } from 'bun:test'
import { flush } from 'solid-js'

import {
  chooseWindowGlass,
  chooseWindowOpacity,
  chooseWindowTransparency,
  normalizeWindowOpacitySnapshot,
  registerWindowOpacityService,
  reportWindowOpacity,
  windowLayerValues,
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
  layers: false,
  focused: true,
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

  test('a shell that predates layers fades the whole window', () => {
    const { layers: _omitted, ...older } = following
    expect(normalizeWindowOpacitySnapshot(older)?.layers).toBe(false)
    const { focused: _focus, ...noFocus } = following
    expect(normalizeWindowOpacitySnapshot(noFocus)?.focused).toBe(true)
    expect(normalizeWindowOpacitySnapshot({ ...following, focused: false })?.focused).toBe(false)
  })

  test('layered fills: the focused pane a step stronger than the base, adding up exactly', () => {
    const layered = { ...following, layers: true }
    expect(windowLayerValues({ ...layered, effective: 'opaque' })).toBeUndefined()
    expect(windowLayerValues({ ...layered, layers: false })).toBeUndefined()
    expect(windowLayerValues(undefined)).toBeUndefined()
    const transparent = windowLayerValues({ ...layered, effective: 'transparent' })
    expect(transparent).toEqual({ level: 'transparent', base: 0.96, focused: 0.985, lift: 0.625 })
    const glass = windowLayerValues(layered)
    expect(glass).toEqual({ level: 'glass', base: 0.7, focused: 0.75, lift: 0.167 })
    // The lift over the base composes to the focused level.
    for (const values of [transparent!, glass!])
      expect(1 - (1 - values.base) * (1 - values.lift)).toBeCloseTo(values.focused, 2)
    // Transparent at full strength is solid: nothing to layer.
    expect(
      windowLayerValues({ ...layered, effective: 'transparent', transparency: 1 })
    ).toBeUndefined()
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

  test('a report about an earlier pick does not move the slider back while a newer one saves', async () => {
    const saves: (() => void)[] = []
    registerWindowOpacityService({
      save: () => undefined,
      saveTransparency: () => new Promise((resolve) => saves.push(resolve)),
    })
    const shell = { ...following, effective: 'transparent', system: 'transparent' } as const
    reportWindowOpacity(shell)
    flush()
    chooseWindowTransparency(0.98)
    flush()
    chooseWindowTransparency(0.975)
    flush()
    saves[0]!()
    await Promise.resolve()
    // The shell answers the first save after the second step.
    reportWindowOpacity({ ...shell, transparency: 0.98, focused: false })
    flush()
    expect(windowOpacitySnapshot()).toMatchObject({ transparency: 0.975, focused: false })
    // Once the newest pick is saved, the shell has the last word again.
    saves[1]!()
    await Promise.resolve()
    await Promise.resolve()
    reportWindowOpacity({ ...shell, transparency: 0.7 })
    flush()
    expect(windowOpacitySnapshot()?.transparency).toBe(0.7)
  })
})
