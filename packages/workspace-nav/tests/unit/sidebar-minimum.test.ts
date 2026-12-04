import { afterEach, expect, test } from 'bun:test'
import { flush } from 'solid-js'

import { resetMeasuredSidebarMinimum, sidebarMinimumFromLayout } from '../../src/sidebar-minimum'
import {
  clampSidebarWidth,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  sidebarMinimumWidth,
} from '../../src/sidebar-width'

afterEach(() => resetMeasuredSidebarMinimum())

const measured = (width: number) => {
  resetMeasuredSidebarMinimum(width)
  flush()
}

// The macOS top bar at the default text size, as SIDEBAR_MIN_WIDTH documents it: a 56px rail,
// the 84px window-control inset, 116px of fixed controls and gaps, and the switcher's parts.
const macos = (nameWidth: number, sidebar = SIDEBAR_MIN_WIDTH) => {
  const leadingWidth = 56 + sidebar - 84
  return {
    leadingWidth,
    slotWidth: leadingWidth - 116,
    slotInlineChrome: 0,
    buttonInlineChrome: 10 + 8,
    buttonGap: 6,
    markWidth: 20,
    chevronWidth: 14,
    nameWidth,
    railLessInset: 56 - 84,
    compactWidth: 96,
  }
}

test('the measured minimum at the default text size is the documented floor', () => {
  expect(sidebarMinimumFromLayout(macos(34.4))).toBe(SIDEBAR_MIN_WIDTH)
})

test('the measured minimum does not depend on the current sidebar width', () => {
  expect(sidebarMinimumFromLayout(macos(34.4, 320))).toBe(SIDEBAR_MIN_WIDTH)
  expect(sidebarMinimumFromLayout(macos(34.4, 200))).toBe(SIDEBAR_MIN_WIDTH)
})

test('a larger text size widens the minimum by what "Home" grew', () => {
  expect(sidebarMinimumFromLayout(macos(40.4))).toBe(SIDEBAR_MIN_WIDTH + 6)
  expect(
    sidebarMinimumFromLayout({ ...macos(40.4), markWidth: 22, chevronWidth: 16, buttonGap: 7 })
  ).toBe(SIDEBAR_MIN_WIDTH + 6 + 2 + 2 + 2)
})

test('the slot stays past its compact breakpoint when that outgrows the name', () => {
  // At 150% root text the 6rem breakpoint is 144px, wider than the switcher with "Home".
  expect(sidebarMinimumFromLayout({ ...macos(34.4), compactWidth: 144 })).toBe(116 + 145 + 28)
})

test('the live minimum never drops below the floor or past the maximum', () => {
  expect(sidebarMinimumWidth()).toBe(SIDEBAR_MIN_WIDTH)
  measured(180)
  expect(sidebarMinimumWidth()).toBe(SIDEBAR_MIN_WIDTH)
  measured(262)
  expect(sidebarMinimumWidth()).toBe(262)
  measured(900)
  expect(sidebarMinimumWidth()).toBe(SIDEBAR_MAX_WIDTH)
})

test('clamping takes the live minimum when given one', () => {
  expect(clampSidebarWidth(240)).toBe(SIDEBAR_MIN_WIDTH)
  expect(clampSidebarWidth(250, 262)).toBe(262)
  expect(clampSidebarWidth(300, 262)).toBe(300)
})
