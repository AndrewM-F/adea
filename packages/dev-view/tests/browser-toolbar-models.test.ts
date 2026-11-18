import { describe, expect, test } from 'bun:test'

import {
  EMPTY_BROWSER_HISTORY,
  canGoBack,
  canGoForward,
  cancelBrowserHistoryStep,
  stepBrowserHistory,
  visitBrowserHistory,
} from '../src/browser/browser-history'
import {
  clampFreeViewportSide,
  freeViewportFor,
  freeViewportRequest,
  parseFreeViewportZoom,
} from '../src/browser/free-viewport'
import { jpegToPdf, pageExportName } from '../src/browser/page-export'

describe('browser history', () => {
  test('pushes visited pages and steps back and forward without pushing again', () => {
    let history = visitBrowserHistory(EMPTY_BROWSER_HISTORY, 'http://a/')
    history = visitBrowserHistory(history, 'http://b/')
    history = visitBrowserHistory(history, 'http://b/')
    expect(history.entries).toEqual(['http://a/', 'http://b/'])
    expect(canGoBack(history)).toBe(true)
    expect(canGoForward(history)).toBe(false)

    const back = stepBrowserHistory(history, -1)!
    expect(back.url).toBe('http://a/')
    // Only pending until the lane shows a: the committed entry is still b.
    expect(back.history.index).toBe(1)
    expect(canGoBack(back.history)).toBe(true)
    expect(visitBrowserHistory(back.history, 'http://b/')).toBe(back.history)
    history = visitBrowserHistory(back.history, 'http://a/')
    expect(history).toEqual({ entries: ['http://a/', 'http://b/'], index: 0 })
    expect(canGoForward(history)).toBe(true)

    // A new page from the middle drops the forward entries.
    history = visitBrowserHistory(history, 'http://c/')
    expect(history.entries).toEqual(['http://a/', 'http://c/'])
    expect(stepBrowserHistory(history, 1)).toBeUndefined()
  })

  test('a step that fails or never starts leaves the committed entry, so it can be retried', () => {
    let history = visitBrowserHistory(EMPTY_BROWSER_HISTORY, 'http://a/')
    history = visitBrowserHistory(history, 'http://b/')
    const committed = history
    const back = stepBrowserHistory(history, -1)!
    history = cancelBrowserHistoryStep(back.history, back.history.pending!)
    expect(history).toEqual({ entries: committed.entries, index: committed.index })
    expect(canGoBack(history)).toBe(true)
    expect(canGoForward(history)).toBe(false)
    expect(stepBrowserHistory(history, -1)?.url).toBe('http://a/')
    // Cancelling a step that was replaced by a newer one leaves the newer one alone.
    const again = stepBrowserHistory(history, -1)!
    expect(cancelBrowserHistoryStep(again.history, { index: 5, url: 'http://x/' })).toBe(
      again.history
    )
  })

  test('a redirect from a step lands as a new page after the committed entry', () => {
    let history = visitBrowserHistory(EMPTY_BROWSER_HISTORY, 'http://a/')
    history = visitBrowserHistory(history, 'http://b/')
    const back = stepBrowserHistory(history, -1)!
    history = visitBrowserHistory(back.history, 'http://login/')
    expect(history).toEqual({ entries: ['http://a/', 'http://b/', 'http://login/'], index: 2 })
  })
})

describe('free viewport', () => {
  test('a kind starts at its own size, fitted', () => {
    expect(freeViewportFor('phone')).toEqual({
      kind: 'phone',
      width: 390,
      height: 844,
      zoom: 'fit',
    })
    expect(freeViewportRequest({ kind: 'tablet', width: 700, height: 900, zoom: 2 })).toEqual({
      width: 700,
      height: 900,
      deviceScaleFactor: 2,
      mobile: true,
    })
  })

  test('typed sides are whole and inside the runtime bounds', () => {
    expect(clampFreeViewportSide('1280.6')).toBe(1280)
    expect(clampFreeViewportSide(10)).toBe(64)
    expect(clampFreeViewportSide('9000')).toBe(4096)
    expect(clampFreeViewportSide('wide')).toBeUndefined()
  })

  test('zoom select values parse back', () => {
    expect(parseFreeViewportZoom('fit')).toBe('fit')
    expect(parseFreeViewportZoom('0.75')).toBe(0.75)
    expect(parseFreeViewportZoom('3')).toBe('fit')
  })
})

describe('page export', () => {
  test('names files after the page', () => {
    expect(pageExportName('http://localhost:3000/', 'png')).toBe('localhost-3000.png')
    expect(pageExportName('https://example.com/docs/intro/', 'pdf')).toBe(
      'example.com-docs-intro.pdf'
    )
    expect(pageExportName(undefined, 'png')).toBe('page.png')
  })

  test('wraps a JPEG in a one-page PDF with a valid cross-reference table', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9])
    const pdf = jpegToPdf(jpeg, 200, 100)
    const text = new TextDecoder('latin1').decode(pdf)
    expect(text.startsWith('%PDF-1.4')).toBe(true)
    expect(text).toContain('/MediaBox [0 0 200 100]')
    expect(text).toContain(`/Length ${jpeg.length}`)
    const startxref = Number(/startxref\n(\d+)/.exec(text)![1])
    expect(text.slice(startxref, startxref + 4)).toBe('xref')
    for (const match of text.matchAll(/^(\d{10}) 00000 n $/gm)) {
      const offset = Number(match[1])
      expect(text.slice(offset).match(/^\d+ 0 obj/)).not.toBeNull()
    }
  })
})
