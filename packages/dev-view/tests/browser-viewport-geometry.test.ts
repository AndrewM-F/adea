// The browser viewport's pixel math: device scale, the drawn page's box, and pane points mapped
// to the page's CSS pixels for clicks, wheels and the picker's outline.
import { describe, expect, test } from 'bun:test'

import {
  deviceScaleFor,
  drawnRect,
  pagePointAt,
  paneBoxFor,
  viewportFor,
  wheelDelta,
} from '../src/browser/browser-viewport-geometry'

describe('device scale', () => {
  test('follows the display pixel ratio within bounds', () => {
    expect(deviceScaleFor(2)).toBe(2)
    expect(deviceScaleFor(1)).toBe(1)
    expect(deviceScaleFor(1.25)).toBe(1.25)
    expect(deviceScaleFor(2.0000001)).toBe(2)
    expect(deviceScaleFor(0.5)).toBe(1)
    expect(deviceScaleFor(9)).toBe(4)
    expect(deviceScaleFor(undefined)).toBe(1)
    expect(deviceScaleFor(Number.NaN)).toBe(1)
  })

  test('the pane box becomes a whole-pixel viewport within the runtime limits', () => {
    expect(viewportFor({ width: 640.4, height: 480.6 })).toEqual({ width: 640, height: 481 })
    expect(viewportFor({ width: 9000, height: 0.2 })).toEqual({ width: 4096, height: 1 })
  })
})

describe('drawn page', () => {
  const element = { left: 10, top: 20, width: 800, height: 600 }

  test('full size fills the canvas box', () => {
    expect(drawnRect(element, { width: 400, height: 400 }, 'fill')).toEqual(element)
  })

  test('free size letterboxes the page at its own aspect ratio, centred', () => {
    expect(drawnRect(element, { width: 400, height: 400 }, 'contain')).toEqual({
      left: 110,
      top: 20,
      width: 600,
      height: 600,
    })
    expect(drawnRect(element, { width: 1600, height: 600 }, 'contain')).toEqual({
      left: 10,
      top: 170,
      width: 800,
      height: 300,
    })
  })
})

describe('pane points to page CSS pixels', () => {
  test('a filled pane maps one to one, whatever the frame bitmap holds', () => {
    // A Retina frame is 2560 device pixels wide; clicks stay in the page's 1280 CSS pixels.
    const drawn = { left: 100, top: 50, width: 1280, height: 720 }
    expect(pagePointAt({ x: 100, y: 50 }, drawn, { width: 1280, height: 720 })).toEqual({
      x: 0,
      y: 0,
    })
    expect(pagePointAt({ x: 740.6, y: 410.2 }, drawn, { width: 1280, height: 720 })).toEqual({
      x: 640,
      y: 360,
    })
  })

  test('a page drawn smaller than its size scales the point up', () => {
    const drawn = { left: 0, top: 0, width: 195, height: 422 }
    expect(pagePointAt({ x: 97.5, y: 211 }, drawn, { width: 390, height: 844 })).toEqual({
      x: 195,
      y: 422,
    })
  })

  test('points off the page, or on its far edge, stay in bounds or are refused', () => {
    const drawn = { left: 0, top: 0, width: 100, height: 100 }
    const frame = { width: 100, height: 100 }
    expect(pagePointAt({ x: -1, y: 5 }, drawn, frame)).toBeUndefined()
    expect(pagePointAt({ x: 5, y: 101 }, drawn, frame)).toBeUndefined()
    expect(pagePointAt({ x: 100, y: 100 }, drawn, frame)).toEqual({ x: 99, y: 99 })
    expect(pagePointAt({ x: 1, y: 1 }, { ...drawn, width: 0 }, frame)).toBeUndefined()
  })

  test('the letterbox margin is not on the page', () => {
    const drawn = drawnRect(
      { left: 0, top: 0, width: 800, height: 600 },
      { width: 400, height: 400 },
      'contain'
    )
    expect(pagePointAt({ x: 50, y: 300 }, drawn, { width: 400, height: 400 })).toBeUndefined()
    expect(pagePointAt({ x: 400, y: 300 }, drawn, { width: 400, height: 400 })).toEqual({
      x: 200,
      y: 200,
    })
  })
})

describe('page boxes to pane pixels', () => {
  test('the picker outline lands on the element as drawn', () => {
    const drawn = { left: 110, top: 20, width: 600, height: 600 }
    expect(
      paneBoxFor(
        { left: 40, top: 80, width: 20, height: 0 },
        drawn,
        { width: 400, height: 400 },
        { x: 10, y: 20 }
      )
    ).toEqual({ left: 160, top: 120, width: 30, height: 1 })
  })
})

describe('wheel deltas', () => {
  test('pixel deltas pass through on a filled pane', () => {
    const drawn = { left: 0, top: 0, width: 800, height: 600 }
    expect(wheelDelta({ x: 3, y: -40 }, 0, drawn, { width: 800, height: 600 })).toEqual({
      x: 3,
      y: -40,
    })
  })

  test('line and page deltas become pixels', () => {
    expect(wheelDelta({ x: 0, y: 3 }, 1, undefined, undefined)).toEqual({ x: 0, y: 48 })
    expect(wheelDelta({ x: 0, y: 1 }, 2, undefined, { width: 400, height: 700 })).toEqual({
      x: 0,
      y: 700,
    })
  })

  test('a page drawn at half size scrolls twice as far as the pointer moved', () => {
    const drawn = { left: 0, top: 0, width: 195, height: 422 }
    expect(wheelDelta({ x: 0, y: 10 }, 0, drawn, { width: 390, height: 844 })).toEqual({
      x: 0,
      y: 20,
    })
  })
})
