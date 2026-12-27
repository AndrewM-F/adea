// The browser viewport's pixel math: device scale, the drawn page's box, and pane points mapped
// to the page's CSS pixels for clicks, wheels and the picker's outline.
import { describe, expect, test } from 'bun:test'

import {
  deviceScaleFor,
  drawnRect,
  framePixelsMatch,
  pageCrop,
  pagePointAt,
  paneBoxFor,
  viewportFor,
  wheelDelta,
  wheelScrollsPane,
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
    expect(viewportFor({ width: 640.4, height: 480.6 })).toEqual({
      width: 640,
      height: 481,
    })
    expect(viewportFor({ width: 9000, height: 0.2 })).toEqual({
      width: 4096,
      height: 1,
    })
  })
})

describe('drawn page', () => {
  const element = { left: 10, top: 20, width: 800, height: 600 }

  test('full size covers the canvas box when the frame has the pane size', () => {
    expect(drawnRect(element, { width: 800, height: 600 }, 'start')).toEqual(element)
  })

  test('full size never stretches a frame of another shape: it is pinned top left at its aspect', () => {
    // The bug seen on macOS: a 640x313 page (a window short by its frame) filled a 640x400 pane,
    // so text was drawn 1.28 times too tall.
    const pane = { left: 0, top: 0, width: 640, height: 400 }
    const drawn = drawnRect(pane, { width: 640, height: 313 }, 'start')
    expect(drawn).toEqual({ left: 0, top: 0, width: 640, height: 313 })
    expect(drawn.width / drawn.height).toBeCloseTo(640 / 313, 6)
    // A frame wider than the pane (the pane just shrank) is scaled down evenly on both axes.
    const wide = drawnRect(pane, { width: 1280, height: 400 }, 'start')
    expect(wide).toEqual({ left: 0, top: 0, width: 640, height: 200 })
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
    expect(pagePointAt({ x: 100, y: 100 }, drawn, frame)).toEqual({
      x: 99,
      y: 99,
    })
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
    expect(wheelDelta({ x: 0, y: 3 }, 1, undefined, undefined)).toEqual({
      x: 0,
      y: 48,
    })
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

describe('a wheel over a page drawn larger than the pane', () => {
  const pane = {
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 2880,
    scrollHeight: 1800,
    clientWidth: 430,
    clientHeight: 780,
  }

  test('moves the pane until its edge, then the page', () => {
    expect(wheelScrollsPane({ x: 0, y: 40 }, pane)).toBe(true)
    expect(wheelScrollsPane({ x: 40, y: 0 }, pane)).toBe(true)
    expect(wheelScrollsPane({ x: 0, y: -40 }, pane)).toBe(false)
    expect(wheelScrollsPane({ x: 0, y: 40 }, { ...pane, scrollTop: 1019.5 })).toBe(false)
    expect(wheelScrollsPane({ x: 0, y: -40 }, { ...pane, scrollTop: 1019.5 })).toBe(true)
  })

  test('follows the direction of most of the gesture', () => {
    const atBottom = { ...pane, scrollTop: 1020 }
    expect(wheelScrollsPane({ x: 2, y: 40 }, atBottom)).toBe(false)
    expect(wheelScrollsPane({ x: 40, y: 2 }, atBottom)).toBe(true)
  })

  test('goes to the page when all of it is in view', () => {
    const fits = { ...pane, scrollWidth: 430, scrollHeight: 780 }
    expect(wheelScrollsPane({ x: 0, y: 40 }, fits)).toBe(false)
  })
})

describe('frame pixels against the CSS area they name', () => {
  test('a frame at one scale on both axes matches, downscaled to the screencast bounds or not', () => {
    // CSS size times the render scale is the canvas backing size.
    expect(framePixelsMatch({ width: 1280, height: 800 }, { width: 640, height: 400 })).toBe(true)
    // Chrome scaled a 1600x1026 surface into 1280x800 bounds: same aspect, still a match.
    expect(framePixelsMatch({ width: 1248, height: 800 }, { width: 800, height: 513 })).toBe(true)
    // An odd height rounds by a pixel.
    expect(framePixelsMatch({ width: 781, height: 401 }, { width: 390, height: 200 })).toBe(true)
  })

  test('a short frame can round by a pixel even when that exceeds two percent', () => {
    expect(framePixelsMatch({ width: 320, height: 41 }, { width: 640, height: 80 })).toBe(true)
  })

  test('the resize tolerance is relative to the expected height', () => {
    const page = { width: 800, height: 500 }
    expect(framePixelsMatch({ width: 800, height: 490 }, page)).toBe(true)
    expect(framePixelsMatch({ width: 800, height: 489 }, page)).toBe(false)
  })

  test('pixels from a surface mid-resize do not match their metadata', () => {
    // Measured from headless Chrome right after a resize to 640x400.
    expect(framePixelsMatch({ width: 1280, height: 626 }, { width: 640, height: 400 })).toBe(false)
    expect(framePixelsMatch({ width: 1248, height: 800 }, { width: 640, height: 400 })).toBe(false)
    expect(framePixelsMatch({ width: 0, height: 800 }, { width: 640, height: 400 })).toBe(false)
  })

  test('a pointer over a pinned frame maps to the page, and the empty strip below maps to nothing', () => {
    const pane = { left: 0, top: 0, width: 640, height: 400 }
    const frame = { width: 640, height: 313 }
    const drawn = drawnRect(pane, frame, 'start')
    expect(pagePointAt({ x: 320, y: 312 }, drawn, frame)).toEqual({
      x: 320,
      y: 312,
    })
    expect(pagePointAt({ x: 320, y: 380 }, drawn, frame)).toBeUndefined()
  })
})

describe('a page in a larger surface', () => {
  test("the Phone preset's page is the top-left of a window held at its minimum width", () => {
    // 390x844 in a 500x844 surface, screencast into 780 px wide: 780x1317 pixels.
    const crop = pageCrop(
      { width: 780, height: 1317 },
      { width: 390, height: 844 },
      { width: 500, height: 844 }
    )
    expect(crop).toEqual({ left: 0, top: 0, width: 608, height: 1317 })
    // What is drawn is the page's shape, so pointer mapping stays exact.
    expect(framePixelsMatch(crop!, { width: 390, height: 844 })).toBe(true)
  })

  test('a minimum window height leaves a bottom strip out of a scaled landscape preview', () => {
    const crop = pageCrop(
      { width: 1266, height: 900 },
      { width: 844, height: 390 },
      { width: 844, height: 600 }
    )
    expect(crop).toEqual({ left: 0, top: 0, width: 1266, height: 585 })
  })

  test('a frame that is the page, or names no surface, is drawn whole', () => {
    const page = { width: 390, height: 844 }
    expect(pageCrop({ width: 780, height: 1688 }, page, undefined)).toBeUndefined()
    expect(pageCrop({ width: 780, height: 1688 }, page, {})).toBeUndefined()
    expect(pageCrop({ width: 780, height: 1688 }, page, page)).toBeUndefined()
    // A surface smaller than the page is no surface around it.
    expect(
      pageCrop({ width: 780, height: 1688 }, page, { width: 300, height: 844 })
    ).toBeUndefined()
  })
})
