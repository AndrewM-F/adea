import { expect, test } from 'bun:test'
import {
  terminalThemeFromStyles,
  terminalFontFromStyles,
  createTerminalFontBinding,
  TERMINAL_FONT_SAMPLE,
  observeTerminalTheme,
  terminalAllowsTransparency,
  TRANSPARENT_TERMINAL_BACKGROUND,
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
  const values: Record<string, string> = { '--terminal-background': 'black' }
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
  const surface = { ownerDocument: { defaultView: view }, parentElement: null }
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
  values['--terminal-background'] = 'white'
  flush()
  expect(applied).toHaveLength(2)
  font.fontSize = '15px'
  flush()
  expect(applied).toHaveLength(3)
  stop()
})

test('a layered window clears the terminal background but keeps the cursor solid', () => {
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
  }
  const applied: { background?: string; cursorAccent?: string }[] = []
  const stop = observeTerminalTheme(surface as unknown as HTMLElement, (theme) =>
    applied.push(theme)
  )
  expect(applied[0]?.background).toBe(TRANSPARENT_TERMINAL_BACKGROUND)
  expect(applied[0]?.cursorAccent).toBe('#101010')
  stop()
})

test('only macOS and Windows terminals can draw a see-through background', () => {
  expect(terminalAllowsTransparency('MacIntel')).toBe(true)
  expect(terminalAllowsTransparency('Win32')).toBe(true)
  expect(terminalAllowsTransparency('Linux x86_64')).toBe(false)
  expect(terminalAllowsTransparency(undefined)).toBe(false)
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
