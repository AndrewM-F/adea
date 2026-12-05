import { afterEach, describe, expect, test } from 'bun:test'
import { flush } from 'solid-js'

import {
  chooseWindowOpacity,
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
})
