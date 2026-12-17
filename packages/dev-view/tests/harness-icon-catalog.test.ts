import { expect, test } from 'bun:test'
import upstream from '@iconify-json/thesvg-color/icons.json'
import { decodeSvgBody, encodeSvgBody } from '../src/app-icons/svg-body-codec'
import generated from '../src/app-icons/thesvg-subset.json'
import { thesvgColorIcon } from '../src/harness-mark-more'

test('the catalog codec round-trips SVG tokens and literal escape codes', () => {
  const body = '<circle cx="1" cy="2" fill="currentColor"/><title>~0, ~A and ~~</title>'
  expect(encodeSvgBody(body).length).toBeLessThan(body.length)
  expect(decodeSvgBody(encodeSvgBody(body))).toBe(body)
})

test('every catalog icon retains the original SVG and viewport in both appearances', () => {
  const originals = upstream.icons as Readonly<
    Record<string, { body: string; width?: number; height?: number; left?: number; top?: number }>
  >
  for (const [app, spec] of Object.entries(generated.catalog)) {
    for (const appearance of ['light', 'dark'] as const) {
      const slug = typeof spec === 'string' ? spec : spec[appearance]
      const icon = originals[slug]!
      expect(thesvgColorIcon(app, appearance)).toEqual({
        body: icon.body,
        viewBox: `${icon.left ?? 0} ${icon.top ?? 0} ${icon.width ?? 24} ${icon.height ?? 24}`,
      })
    }
  }
  expect(thesvgColorIcon('missing-fixture', 'dark')).toBeUndefined()
})

test('the packed catalog retains its byte savings', () => {
  let packed = 0
  let original = 0
  for (const { b } of Object.values(generated.icons)) {
    packed += Buffer.byteLength(b)
    original += Buffer.byteLength(decodeSvgBody(b))
  }
  expect(original - packed).toBeGreaterThan(25_000)
})

test('every plugin logo retains the pack SVG in both appearances', async () => {
  const { pluginColorIcon } = await import('../src/plugin-icons-more')
  const plugins = (await import('../src/app-icons/plugin-icons-subset.json')).default
  const originals = upstream.icons as Readonly<
    Record<string, { body: string; width?: number; height?: number; left?: number; top?: number }>
  >
  expect(Object.keys(plugins.catalog).length).toBeGreaterThan(100)
  for (const [productKey, spec] of Object.entries(plugins.catalog)) {
    for (const appearance of ['light', 'dark'] as const) {
      const slug = typeof spec === 'string' ? spec : (spec as Record<string, string>)[appearance]!
      const icon = originals[slug]!
      expect(pluginColorIcon(productKey, appearance)).toEqual({
        body: icon.body,
        viewBox: `${icon.left ?? 0} ${icon.top ?? 0} ${icon.width ?? 24} ${icon.height ?? 24}`,
      })
    }
  }
  expect(pluginColorIcon('missing-fixture', 'light')).toBeUndefined()
})
