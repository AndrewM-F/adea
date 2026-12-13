import { expect, test } from 'bun:test'
import {
  colorFgBg,
  colorSchemeOfBackground,
  colorSchemeReport,
  installColorSchemeReports,
  oscColor,
  parseCssColor,
} from '../src/terminal/color-scheme'

type Params = (number | number[])[]
type Csi = { prefix?: string; final: string }

/** A parser that records the handlers and runs them the way xterm does: newest first. */
function fakeTerminal() {
  const csi: { id: Csi; handler: (params: Params) => boolean }[] = []
  const osc: { ident: number; handler: (data: string) => boolean }[] = []
  const terminal = {
    parser: {
      registerCsiHandler(id: Csi, handler: (params: Params) => boolean) {
        const entry = { id, handler }
        csi.push(entry)
        return { dispose: () => csi.splice(csi.indexOf(entry), 1) }
      },
      registerOscHandler(ident: number, handler: (data: string) => boolean) {
        const entry = { ident, handler }
        osc.push(entry)
        return { dispose: () => osc.splice(osc.indexOf(entry), 1) }
      },
    },
  }
  return {
    terminal: terminal as never,
    csi(prefix: string, final: string, params: Params): boolean {
      return csi
        .filter((entry) => entry.id.prefix === prefix && entry.id.final === final)
        .some((entry) => entry.handler(params))
    },
    osc(ident: number, data: string): boolean {
      return osc.filter((entry) => entry.ident === ident).some((entry) => entry.handler(data))
    },
    handlers: () => csi.length + osc.length,
  }
}

test('backgrounds classify as dark or light by contrast with black and white text', () => {
  expect(colorSchemeOfBackground('#1e1e2e')).toBe('dark')
  expect(colorSchemeOfBackground('#eff1f5')).toBe('light')
  expect(colorSchemeOfBackground('rgb(0 43 54)')).toBe('dark')
  expect(colorSchemeOfBackground('rgba(253, 246, 227, 1)')).toBe('light')
  // Mid grey: black text reads better from ~#777 up.
  expect(colorSchemeOfBackground('#808080')).toBe('light')
  expect(colorSchemeOfBackground('#606060')).toBe('dark')
  expect(colorSchemeOfBackground('transparent')).toBeUndefined()
  expect(colorSchemeOfBackground('rgba(255, 255, 255, 0.1)')).toBeUndefined()
  // The catalogue themes write their roles in OKLCH, and computed styles keep that form.
  expect(colorSchemeOfBackground('oklch(0.2 0.02 260)')).toBe('dark')
  expect(colorSchemeOfBackground('oklch(0.98 0.01 90)')).toBe('light')
  expect(colorSchemeOfBackground('oklch(0.98 0.01 90 / 0.2)')).toBeUndefined()
  expect(colorSchemeOfBackground(undefined)).toBeUndefined()
})

test('colours parse from the resolved forms and report as xterm does', () => {
  expect(parseCssColor('#abc')).toEqual({ r: 170, g: 187, b: 204, a: 1 })
  expect(parseCssColor('#11223380')?.a).toBeCloseTo(0.5, 2)
  expect(parseCssColor('rgb(100% 0% 50%)')).toEqual({ r: 255, g: 0, b: 127.5, a: 1 })
  expect(oscColor('#1e1e2e')).toBe('rgb:1e1e/1e1e/2e2e')
  expect(oscColor('transparent')).toBeUndefined()
  expect(colorSchemeReport('dark')).toBe('\x1b[?997;1n')
  expect(colorSchemeReport('light')).toBe('\x1b[?997;2n')
  expect(colorFgBg('dark')).toBe('15;0')
  expect(colorFgBg('light')).toBe('0;15')
})

/** A parsed colour as rounded channels and its alpha. */
function rgb(value: string) {
  const color = parseCssColor(value)
  return color && [color.r, color.g, color.b].map(Math.round).concat(color.a)
}

test('OKLCH and OKLab, the themes’ own form, convert to sRGB as the canvas draws them', () => {
  // adea-dark's terminal background and foreground, as Chromium's canvas draws them.
  expect(rgb('oklch(0.1756 0.0063 300.91)')).toEqual([17, 16, 19, 1])
  expect(rgb('oklch(0.942 0.0054 297.72)')).toEqual([236, 235, 239, 1])
  expect(rgb('oklch(1 0 0)')).toEqual([255, 255, 255, 1])
  expect(rgb('OKLCH(0% 0 none)')).toEqual([0, 0, 0, 1])
  expect(rgb('oklch(62.8% 0.2577 29.23deg / 50%)')).toEqual([255, 0, 0, 0.5])
  expect(rgb('oklab(0.628 0.2249 0.1258 / 0.25)')).toEqual([255, 0, 0, 0.25])
  // Out of the sRGB gamut clips per channel, as the canvas does.
  expect(
    rgb('oklch(0.7 0.5 145)')
      ?.slice(0, 3)
      .every((channel) => channel! >= 0 && channel! <= 255)
  ).toBe(true)
  expect(parseCssColor('oklch(0.5 0.1)')).toBeUndefined()
  expect(parseCssColor('oklch(a b c)')).toBeUndefined()
})

test('a 996 query is answered with the current scheme; other device status queries pass through', () => {
  const fake = fakeTerminal()
  const replies: string[] = []
  const reports = installColorSchemeReports(fake.terminal, (data) => replies.push(data))
  // Before a theme is known the terminal stays silent, like one without the feature.
  expect(fake.csi('?', 'n', [996])).toBe(true)
  expect(replies).toEqual([])
  reports.update({ background: '#ffffff' })
  expect(fake.csi('?', 'n', [996])).toBe(true)
  expect(fake.csi('?', 'n', [6])).toBe(false)
  expect(replies).toEqual(['\x1b[?997;2n'])
})

test('programs in mode 2031 hear each light/dark switch, and only then', () => {
  const fake = fakeTerminal()
  const replies: string[] = []
  const reports = installColorSchemeReports(fake.terminal, (data) => replies.push(data))
  reports.update({ background: '#1e1e2e' })
  // Not subscribed: a switch is silent.
  reports.update({ background: '#eff1f5' })
  expect(replies).toEqual([])
  // Several modes in one DECSET: xterm still handles the others (the handler returns false).
  expect(fake.csi('?', 'h', [1049, 2031])).toBe(false)
  expect(reports.subscribed()).toBe(true)
  reports.update({ background: '#f0f0f0' })
  expect(replies).toEqual([])
  reports.update({ background: '#101010' })
  expect(replies).toEqual(['\x1b[?997;1n'])
  // A transparent background (layered window) says nothing about the scheme.
  reports.update({ background: 'transparent' })
  expect(replies).toEqual(['\x1b[?997;1n'])
  expect(fake.csi('?', 'l', [2031])).toBe(false)
  reports.update({ background: '#ffffff' })
  expect(replies).toEqual(['\x1b[?997;1n'])
  expect(reports.scheme()).toBe('light')
})

test('the real background answers OSC 11 while the terminal draws a transparent one', () => {
  const fake = fakeTerminal()
  const replies: string[] = []
  const reports = installColorSchemeReports(fake.terminal, (data) => replies.push(data))
  // Unknown background: xterm answers from its own theme.
  expect(fake.osc(11, '?')).toBe(false)
  reports.update({ background: '#fdf6e3' })
  expect(fake.osc(11, '?')).toBe(true)
  expect(replies).toEqual(['\x1b]11;rgb:fdfd/f6f6/e3e3\x1b\\'])
  // Setting the background is xterm's.
  expect(fake.osc(11, '#000000')).toBe(false)
  reports.dispose()
  expect(fake.handlers()).toBe(0)
})
