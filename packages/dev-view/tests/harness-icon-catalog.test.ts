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

test('shared logo drawings ship once across the two lazy catalogs', async () => {
  const plugins = (await import('../src/app-icons/plugin-icons-subset.json')).default
  const shared = (await import('../src/app-icons/shared-icons.json')).default
  const names = [generated.icons, plugins.icons, shared].flatMap((icons) => Object.keys(icons))
  expect(new Set(names).size).toBe(names.length)
  expect(JSON.stringify(shared).length).toBeGreaterThan(30_000)
})

test('the compact file catalog preserves every SVG and alias', async () => {
  const original = (await import('@iconify-json/catppuccin/icons.json')).default
  const packed = (await import('../src/app-icons/file-icons.json')).default
  const { iconEngine } = await import('../src/file-icons/engine')
  expect(packed.aliases).toEqual(original.aliases)
  expect(Object.keys(packed.icons)).toEqual(Object.keys(original.icons))
  for (const [name, { body }] of Object.entries(original.icons)) {
    expect(decodeURIComponent(iconEngine.iconUrl(name))).toContain(
      'viewBox="0 0 16 16">' + body + '</svg>'
    )
  }
  expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(original).length - 20000)
})

test('the decoder preserves unknown and incomplete escapes alongside adjacent tokens', () => {
  expect(decodeSvgBody('~!~0~~~3~')).toBe('~! fill="~ d="~')
  expect(decodeSvgBody('~~0~🙂~')).toBe('~0~🙂~')
  expect(decodeSvgBody('')).toBe('')
})

test('repeated catalog reads return independent values and ignore inherited keys', async () => {
  const { pluginColorIcon } = await import('../src/plugin-icons-more')
  const plugins = (await import('../src/app-icons/plugin-icons-subset.json')).default
  for (const [lookup, catalog] of [
    [thesvgColorIcon, generated.catalog],
    [pluginColorIcon, plugins.catalog],
  ] as const) {
    const key = Object.keys(catalog)[0]!
    const first = lookup(key, 'light')
    expect(first).toBeDefined()
    const next = lookup(key, 'light')
    expect(next).toEqual(first)
    expect(next).not.toBe(first)
    expect(lookup('constructor', 'dark')).toBeUndefined()
    expect(lookup('__proto__', 'light')).toBeUndefined()
  }
})
