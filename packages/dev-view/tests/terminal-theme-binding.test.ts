import { expect, test } from 'bun:test'
import {
  terminalThemeFromStyles,
  terminalFontFromStyles,
  createTerminalFontBinding,
  TERMINAL_FONT_SAMPLE,
  observeTerminalTheme,
  resolveTerminalTheme,
  createColorResolver,
  matchBackground,
} from '../src/terminal/theme-binding'

test('terminal roles map all ANSI slots without retaining an unrelated palette', () => {
  const values: Record<string, string> = {
    '--terminal-background': '#112233',
    '--terminal-foreground': '#ddeeff',
    '--terminal-cursor': '#abcdef',
    '--terminal-selection': '#445566',
  }
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
  for (const [index, name] of names.entries()) {
    values[`--terminal-ansi-${name}`] = `#00000${index}`
    values[`--terminal-ansi-bright-${name}`] = `#11111${index}`
  }
  const theme = terminalThemeFromStyles({ getPropertyValue: (role) => values[role] ?? '' })
  expect(theme.background).toBe('#112233')
  expect(theme.foreground).toBe('#ddeeff')
  expect(theme.cursor).toBe('#abcdef')
  expect(theme.cursorAccent).toBe(theme.background)
  expect(theme.selectionBackground).toBe('#445566')
  for (const [index, name] of names.entries()) {
    expect(theme[name as keyof typeof theme]).toBe(`#00000${index}`)
    const bright = `bright${name[0]!.toUpperCase()}${name.slice(1)}`
    expect(theme[bright as keyof typeof theme]).toBe(`#11111${index}`)
  }
})

test('absent canonical tokens do not inject a competing fallback theme', () => {
  const theme = terminalThemeFromStyles({ getPropertyValue: () => ' ' })
  expect(Object.values(theme).every((value) => value === undefined)).toBe(true)
})

test('terminal typography follows the computed code surface, including text scaling', () => {
  expect(
    terminalFontFromStyles({ fontFamily: 'JetBrains Mono, monospace', fontSize: '18px' })
  ).toEqual({
    fontFamily: 'JetBrains Mono, monospace',
    fontSize: 18,
  })
  expect(
    terminalFontFromStyles({ fontFamily: 'JetBrains Mono, monospace', fontSize: '36px' })
  ).toEqual({
    fontFamily: 'JetBrains Mono, monospace',
    fontSize: 36,
  })
  expect(terminalFontFromStyles({ fontFamily: '', fontSize: '' })).toEqual({
    fontFamily: undefined,
    fontSize: undefined,
  })
})

test('terminal waits for font readiness and ignores an obsolete font completion', async () => {
  const committed: { fontFamily: string; fontSize: number }[] = []
  let finish: ((faces: FontFace[]) => void) | undefined
  const requested: string[] = []
  const binding = createTerminalFontBinding(
    {
      check: (description) =>
        description.includes('monospace') && !description.includes('JetBrains'),
      load: (description) => {
        requested.push(description)
        return new Promise<FontFace[]>((resolve) => {
          finish = resolve
        })
      },
    },
    (font) => committed.push(font)
  )
  binding.update({ fontFamily: 'monospace', fontSize: '12px' })
  expect(requested).toEqual([])
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px' })
  expect(committed).toEqual([{ fontFamily: 'monospace', fontSize: 12 }])
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px' })
  expect(requested).toHaveLength(1)
  binding.update({ fontFamily: 'monospace', fontSize: '18px' })
  finish?.([])
  await Promise.resolve()
  expect(committed).toEqual([
    { fontFamily: 'monospace', fontSize: 12 },
    { fontFamily: 'monospace', fontSize: 18 },
  ])
  binding.dispose()
})

test('terminal applies a loaded font once and never writes after disposal', async () => {
  const committed: { fontFamily: string; fontSize: number }[] = []
  const pending: ((faces: FontFace[]) => void)[] = []
  const binding = createTerminalFontBinding(
    {
      check: () => false,
      load: () => new Promise<FontFace[]>((resolve) => pending.push(resolve)),
    },
    (font) => committed.push(font)
  )
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px' })
  pending[0]?.([])
  await Promise.resolve()
  expect(committed).toEqual([{ fontFamily: 'JetBrains Mono, monospace', fontSize: 16 }])
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '20px' })
  binding.dispose()
  pending[1]?.([])
  await Promise.resolve()
  expect(committed).toHaveLength(1)
})

test('terminal retains the declared fallback when an optional font cannot load', async () => {
  const committed: { fontFamily: string; fontSize: number }[] = []
  const binding = createTerminalFontBinding(
    {
      check: () => false,
      load: () => Promise.reject(new Error('font unavailable')),
    },
    (font) => committed.push(font)
  )
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px' })
  await Promise.resolve()
  expect(committed).toEqual([{ fontFamily: 'JetBrains Mono, monospace', fontSize: 16 }])
  binding.dispose()
})

test('an ancestor restyle that leaves the terminal roles and font alone applies nothing', () => {
  const values: Record<string, string> = { '--terminal-background': '#000000' }
  const font = { fontFamily: 'monospace', fontSize: '13px' }
  let notify: (() => void) | undefined
  const frames: (() => void)[] = []
  const view = {
    getComputedStyle: () => ({
      getPropertyValue: (role: string) => values[role] ?? '',
      ...font,
    }),
    MutationObserver: class {
      constructor(callback: () => void) {
        notify = callback
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => undefined,
  }
  const surface = { ownerDocument: { defaultView: view }, parentElement: null, isConnected: true }
  const applied: unknown[] = []
  const stop = observeTerminalTheme(surface as unknown as HTMLElement, (theme) =>
    applied.push(theme)
  )
  expect(applied).toHaveLength(1)
  const flush = () => {
    notify?.()
    for (const frame of frames.splice(0)) frame()
  }
  flush()
  flush()
  expect(applied).toHaveLength(1)
  values['--terminal-background'] = '#ffffff'
  flush()
  expect(applied).toHaveLength(2)
  font.fontSize = '15px'
  flush()
  expect(applied).toHaveLength(3)
  stop()
})

test('a layered window keeps the theme’s terminal background (never a cleared, black grid)', () => {
  const layered = new Set<string>(['data-window-layers'])
  const view = {
    getComputedStyle: () => ({
      getPropertyValue: (role: string) => (role === '--terminal-background' ? '#101010' : ''),
      fontFamily: 'monospace',
      fontSize: '13px',
    }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
  }
  const surface = {
    ownerDocument: {
      defaultView: view,
      documentElement: { hasAttribute: (name: string) => layered.has(name) },
    },
    parentElement: null,
    isConnected: true,
  }
  const applied: { background?: string; cursorAccent?: string }[] = []
  const stop = observeTerminalTheme(surface as unknown as HTMLElement, (theme) =>
    applied.push(theme)
  )
  expect(applied[0]?.background).toBe('#101010')
  expect(applied[0]?.cursorAccent).toBe('#101010')
  stop()
})

test('the font load covers a file-icon glyph, so the bundled symbols face is ready', () => {
  const texts: (string | undefined)[] = []
  const binding = createTerminalFontBinding(
    {
      check: (_description, text) => {
        texts.push(text)
        return false
      },
      load: (_description, text) => {
        texts.push(text)
        return new Promise<FontFace[]>(() => {})
      },
    },
    () => {}
  )
  binding.update({ fontFamily: "JetBrains Mono, 'ADEA Symbols'", fontSize: '13px' })
  expect(texts).toEqual([TERMINAL_FONT_SAMPLE, TERMINAL_FONT_SAMPLE])
  expect(TERMINAL_FONT_SAMPLE.codePointAt(1)).toBeGreaterThanOrEqual(0xe000)
  binding.dispose()
})

test('a font still loading reads as pending until it commits (adea#348 Q36)', async () => {
  const pending: ((faces: FontFace[]) => void)[] = []
  const binding = createTerminalFontBinding(
    {
      check: (description) => !description.includes('JetBrains'),
      load: () => new Promise<FontFace[]>((resolve) => pending.push(resolve)),
    },
    () => undefined
  )
  binding.update({ fontFamily: 'monospace', fontSize: '12px' })
  expect(binding.pending()).toBe(false)
  binding.update({ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px' })
  expect(binding.pending()).toBe(true)
  pending[0]?.([])
  await Promise.resolve()
  expect(binding.pending()).toBe(false)
  binding.dispose()
})

test('every theme role reaches xterm as hex: an OKLCH theme paints the same in DOM and WebGL', () => {
  const resolve = createColorResolver(undefined)
  const theme = resolveTerminalTheme(
    {
      background: 'oklch(0.1756 0.0063 300.91)',
      foreground: 'oklch(0.942 0.0054 297.72)',
      cursor: 'oklch(0.6182 0.1935 258.33)',
      cursorAccent: 'oklch(0.1756 0.0063 300.91)',
      selectionBackground: 'oklch(0.9425 0.0111 243.66)',
      blue: 'oklch(0.7153 0.1518 253.31)',
      brightWhite: 'oklch(1 0 0)',
    },
    resolve
  )
  expect(theme.background).toBe('#111013')
  expect(theme.cursorAccent).toBe('#111013')
  expect(theme.foreground).toBe('#ecebef')
  expect(theme.brightWhite).toBe('#ffffff')
  for (const value of Object.values(theme)) expect(value).toMatch(/^#[\da-f]{6}$/)
})

test('selected text can be read when the selection has the colour of the text', () => {
  const resolve = createColorResolver(undefined)
  // ADEA's light theme.
  const theme = resolveTerminalTheme(
    {
      background: 'oklch(100% 0 0)',
      foreground: 'oklch(25.42% .0111 254.04)',
      cursor: 'oklch(53.99% .1906 257.48)',
      selectionBackground: 'oklch(25.42% .0111 254.04)',
    },
    resolve
  )
  expect(theme.selectionForeground).toBe('#ffffff')
  // The other search matches keep the text's colour, so theirs is a light tint.
  expect(matchBackground(theme)).toBe('#c2daf6')
  const readable = resolveTerminalTheme(
    { background: '#112233', foreground: '#ddeeff', selectionBackground: '#445566' },
    resolve
  )
  expect('selectionForeground' in readable).toBe(false)
  expect(matchBackground(readable)).toBe('#445566')
})

test('a translucent background is made opaque; translucent text lies over it; selection keeps alpha', () => {
  const resolve = createColorResolver(undefined)
  const theme = resolveTerminalTheme(
    {
      // Never xterm's black for a background with alpha (its canvas parse refuses one).
      background: 'rgba(16, 32, 48, 0.4)',
      foreground: 'rgb(255 255 255 / 50%)',
      cursorAccent: 'rgba(16, 32, 48, 0.4)',
      selectionBackground: '#ffffff80',
      red: 'oklch(62.8% 0.2577 29.23 / 0)',
    },
    resolve
  )
  expect(theme.background).toBe('#102030')
  expect(theme.cursorAccent).toBe('#102030')
  expect(theme.foreground).toBe('#889098')
  expect(theme.selectionBackground).toBe('#ffffff80')
  expect(theme.red).toBe('#102030')
})

test('a transparent background is left unset; a colour this cannot read goes on as written', () => {
  const theme = resolveTerminalTheme(
    {
      background: 'rgba(0, 0, 0, 0)',
      foreground: 'color-mix(in srgb, red, blue)',
    },
    createColorResolver(undefined)
  )
  expect('background' in theme).toBe(false)
  expect(theme.foreground).toBe('color-mix(in srgb, red, blue)')
  expect(resolveTerminalTheme({ background: undefined }, () => undefined)).toEqual({})
})

test('other CSS colour forms resolve through a canvas, once per value; non-colours are refused', () => {
  const painted: Record<string, number[]> = {
    rebeccapurple: [102, 51, 153, 255],
  }
  let reads = 0
  let fillStyle = '#000000'
  const context = {
    get fillStyle() {
      return fillStyle
    },
    set fillStyle(value: string) {
      // Canvas accepts named colors and exposes their canonical hex serialization.
      if (value === 'black') fillStyle = '#000000'
      else if (value === 'white') fillStyle = '#ffffff'
      else if (value.startsWith('#') || value in painted) fillStyle = value
    },
    globalCompositeOperation: 'source-over',
    fillRect: () => undefined,
    getImageData: () => {
      reads += 1
      return {
        data: Uint8ClampedArray.from(painted[fillStyle] ?? [0, 0, 0, 0]),
      }
    },
  }
  const document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => context }),
  }
  const resolve = createColorResolver(document as unknown as Document)
  expect(resolve('rebeccapurple')).toEqual({ r: 102, g: 51, b: 153, a: 1 })
  expect(resolve('rebeccapurple')).toEqual({ r: 102, g: 51, b: 153, a: 1 })
  expect(reads).toBe(1)
  expect(resolve('not-a-colour')).toBeUndefined()
  // The forms the themes write never touch the canvas.
  expect(resolve('oklch(1 0 0)')?.r).toBeCloseTo(255, 6)
  expect(reads).toBe(1)
})

test('a surface off the page is never read; it is read again when it is back, under its new ancestors', () => {
  const values: Record<string, string> = {
    '--terminal-background': 'oklch(0.1756 0.0063 300.91)',
    '--terminal-ansi-blue': 'oklch(0.7153 0.1518 253.31)',
  }
  const frames: (() => void)[] = []
  let resized: (() => void) | undefined
  const observed: unknown[] = []
  const view = {
    // Off the page every custom property reads as empty, as in a browser.
    getComputedStyle: () => ({
      getPropertyValue: (role: string) => (surface.isConnected ? (values[role] ?? '') : ''),
      fontFamily: 'monospace',
      fontSize: '13px',
    }),
    MutationObserver: class {
      observe(node: unknown) {
        observed.push(node)
      }
      disconnect() {
        observed.length = 0
      }
    },
    ResizeObserver: class {
      constructor(callback: () => void) {
        resized = callback
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => undefined,
  }
  const host = { parentElement: null }
  const surface = {
    ownerDocument: { defaultView: view },
    parentElement: null as unknown,
    isConnected: false,
  }
  const applied: { background?: string; blue?: string }[] = []
  const stop = observeTerminalTheme(surface as unknown as HTMLElement, (theme) =>
    applied.push(theme)
  )
  // Opened before it was inserted: nothing applied, so no black default stands in for the theme.
  expect(applied).toHaveLength(0)
  resized?.()
  expect(frames).toHaveLength(0)
  // Inserted under a host: laid out, the chain is observed again and the theme read.
  surface.isConnected = true
  surface.parentElement = host
  resized?.()
  expect(observed).toEqual([surface, host])
  for (const frame of frames.splice(0)) frame()
  expect(applied).toEqual([
    expect.objectContaining({
      background: '#111013',
      blue: expect.stringMatching(/^#/),
    }),
  ])
  // Kept off the page (a session switch), an ancestor restyle reads nothing; back, it reads again.
  surface.isConnected = false
  values['--terminal-background'] = 'oklch(1 0 0)'
  resized?.()
  expect(frames).toHaveLength(0)
  surface.isConnected = true
  resized?.()
  for (const frame of frames.splice(0)) frame()
  expect(applied.at(-1)?.background).toBe('#ffffff')
  expect(applied).toHaveLength(2)
  stop()
})
