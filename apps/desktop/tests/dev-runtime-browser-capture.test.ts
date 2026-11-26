// dev.browser.capture: the region asked for, the scale it starts at, and the encode ladder that
// keeps every image under the chat attachment limit or refuses.
import { describe, expect, test } from 'bun:test'

import {
  CAPTURE_MAX_EDGE,
  CAPTURE_MAX_PIXELS,
  CAPTURE_MAX_PAGE_HEIGHT,
  captureAttempts,
  captureFitted,
  CaptureError,
  encodedImageSize,
  initialCaptureScale,
  type CdpCall,
} from '../shell/src/dev-runtime/browser/capture'

function png(width: number, height: number, extra = 0): Buffer {
  const bytes = Buffer.alloc(24 + extra)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function jpeg(width: number, height: number, extra = 0): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x04, 0, 0]
  const sof0 = [0xff, 0xc0, 0x00, 0x0b, 8, height >> 8, height & 255, width >> 8, width & 255, 1]
  return Buffer.concat([Buffer.from([0xff, 0xd8, ...app0, ...sof0, 0, 0]), Buffer.alloc(extra)])
}

type Shot = Readonly<{ format: string; quality?: number; clip: Record<string, number> }>

function fakeCdp(
  options: {
    encode?: (shot: Shot) => Buffer
    dpr?: number
    element?: Record<string, unknown> | null
    content?: { width: number; height: number }
  } = {}
) {
  const shots: Shot[] = []
  const calls: string[] = []
  const cdp: CdpCall = async <T>(method: string, params: Record<string, unknown> = {}) => {
    calls.push(method)
    const answer = (value: unknown) => value as T
    switch (method) {
      case 'Page.getFrameTree':
        return answer({ frameTree: { frame: { id: 'frame-1' } } })
      case 'Page.createIsolatedWorld':
        return answer({ executionContextId: 7 })
      case 'Page.getLayoutMetrics':
        return answer({
          cssLayoutViewport: { pageX: 0, pageY: 100, clientWidth: 1000, clientHeight: 600 },
          cssContentSize: options.content ?? { width: 1000, height: 3000 },
        })
      case 'Runtime.evaluate': {
        const expression = String(params.expression)
        if (expression === 'window.devicePixelRatio')
          return answer({ result: { value: options.dpr ?? 2 } })
        if (expression === 'location.href')
          return answer({ result: { value: 'https://example.test/' } })
        if (expression === 'document.title') return answer({ result: { value: 'Example' } })
        if (expression.startsWith('document.querySelector('))
          return answer({ result: options.element === null ? {} : { objectId: 'node-1' } })
        throw new Error(`unexpected expression ${expression}`)
      }
      case 'Runtime.callFunctionOn':
        return answer({ result: { value: options.element } })
      case 'DOM.describeNode':
        return answer({ node: { backendNodeId: 42 } })
      case 'Accessibility.getPartialAXTree':
        return answer({ nodes: [{ role: { value: 'button' }, name: { value: 'Save' } }] })
      case 'Runtime.releaseObject':
        return answer({})
      case 'Page.captureScreenshot': {
        const shot = params as unknown as Shot
        shots.push(shot)
        const encoded = options.encode?.(shot) ?? png(10, 10)
        return answer({ data: encoded.toString('base64') })
      }
      default:
        throw new Error(`unexpected ${method}`)
    }
  }
  return { cdp, shots, calls }
}

const base = { maxBytes: 100_000, worldName: 'adea-capture-test' } as const

describe('capture sizing', () => {
  test('reads the size a PNG or JPEG declares', () => {
    expect(encodedImageSize(png(640, 480))).toEqual({ width: 640, height: 480 })
    expect(encodedImageSize(jpeg(300, 200))).toEqual({ width: 300, height: 200 })
    expect(encodedImageSize(new Uint8Array([1, 2, 3]))).toBeUndefined()
  })

  test('starts at device scale and lowers it past the edge and pixel limits', () => {
    expect(initialCaptureScale({ x: 0, y: 0, width: 200, height: 100 }, 2)).toBe(2)
    const tall = initialCaptureScale({ x: 0, y: 0, width: 100, height: 16_000 }, 2)
    expect(tall * 16_000).toBeLessThanOrEqual(CAPTURE_MAX_EDGE)
    const wide = initialCaptureScale({ x: 0, y: 0, width: 2000, height: 2000 }, 2)
    expect(wide * 2000 * (wide * 2000)).toBeLessThanOrEqual(CAPTURE_MAX_PIXELS + 1)
  })

  test('small images try PNG first, large ones go straight to JPEG', () => {
    const small = captureAttempts({ x: 0, y: 0, width: 300, height: 200 }, 2)
    expect(small[0]).toEqual({ format: 'png' })
    const large = captureAttempts({ x: 0, y: 0, width: 1000, height: 600 }, 2)
    expect(large.map((attempt) => attempt.format)).toEqual(['jpeg', 'jpeg', 'jpeg', 'jpeg'])
  })
})

describe('captureFitted', () => {
  test('the visible area at device scale, in an isolated world', async () => {
    const fake = fakeCdp({ encode: () => jpeg(2000, 1200) })
    const shot = await captureFitted(fake.cdp, { ...base, mode: 'viewport' })
    expect(shot.format).toBe('jpeg')
    expect(shot.clip).toEqual({ x: 0, y: 100, width: 1000, height: 600 })
    expect(shot.scale).toBe(2)
    expect(shot.page).toEqual({
      url: 'https://example.test/',
      title: 'Example',
      width: 1000,
      height: 600,
      scrollX: 0,
      scrollY: 100,
      deviceScaleFactor: 2,
    })
    expect(fake.shots[0]).toMatchObject({ captureBeyondViewport: false })
    expect(fake.calls).toContain('Page.createIsolatedWorld')
  })

  test('a full page goes beyond the viewport and is cut at the page height limit', async () => {
    const fake = fakeCdp({ content: { width: 1000, height: 50_000 }, encode: () => jpeg(10, 10) })
    const shot = await captureFitted(fake.cdp, { ...base, mode: 'full_page' })
    expect(shot.clip).toEqual({ x: 0, y: 0, width: 1000, height: CAPTURE_MAX_PAGE_HEIGHT })
    expect(fake.shots[0]).toMatchObject({ captureBeyondViewport: true })
  })

  test('an element is cropped with padding and described with Chrome role and name', async () => {
    const fake = fakeCdp({
      element: {
        selector: '#save',
        tag: 'button',
        role: '',
        name: '',
        html: '<button id="save">Save</button>',
        text: 'Save',
        box: { x: 100, y: 50, width: 80, height: 30 },
        styles: { color: 'rgb(0, 0, 0)', 'Bad Name': 'x' },
      },
    })
    const shot = await captureFitted(fake.cdp, { ...base, mode: 'element', selector: '#save' })
    expect(shot.clip).toEqual({ x: 92, y: 142, width: 96, height: 46 })
    expect(shot.format).toBe('png')
    expect(shot.element).toMatchObject({ selector: '#save', role: 'button', name: 'Save' })
    expect(shot.element?.styles).toEqual({ color: 'rgb(0, 0, 0)' })
    expect(fake.calls).toContain('Runtime.releaseObject')
  })

  test('an element that is gone falls back to the clip, else refuses not_found', async () => {
    const fake = fakeCdp({ element: null })
    const clip = { x: 10, y: 10, width: 50, height: 20 }
    const shot = await captureFitted(fake.cdp, { ...base, mode: 'element', selector: '#x', clip })
    expect(shot.element).toBeUndefined()
    await expect(
      captureFitted(fakeCdp({ element: null }).cdp, { ...base, mode: 'element', selector: '#x' })
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  test('a selector with control characters is refused', async () => {
    await expect(
      captureFitted(fakeCdp().cdp, { ...base, mode: 'element', selector: 'a\nb' })
    ).rejects.toBeInstanceOf(CaptureError)
  })

  test('steps down quality, then scale, until the image fits', async () => {
    const fake = fakeCdp({
      encode: (shot) =>
        jpeg(10, 10, shot.clip.scale! < 0.7 && (shot.quality ?? 100) <= 60 ? 10 : 200_000),
    })
    const shot = await captureFitted(fake.cdp, { ...base, mode: 'viewport' })
    expect(shot.bytes.byteLength).toBeLessThanOrEqual(base.maxBytes)
    const tried = fake.shots.map((one) => [one.quality, Math.round(one.clip.scale! * 1000)])
    expect(tried.slice(0, 4)).toEqual([
      [85, 1000],
      [72, 1000],
      [60, 1000],
      [48, 1000],
    ])
    expect(tried.at(-1)).toEqual([60, 563])
  })

  test('refuses limit_exceeded rather than return an image over the budget', async () => {
    const fake = fakeCdp({ encode: () => jpeg(10, 10, 200_000) })
    await expect(captureFitted(fake.cdp, { ...base, mode: 'viewport' })).rejects.toMatchObject({
      code: 'limit_exceeded',
    })
    // Six rounds of four JPEG qualities, with PNG first once the image is small.
    expect(fake.shots.length).toBe(26)
    expect(fake.shots.filter((one) => one.format === 'png')).toHaveLength(2)
  })
})
