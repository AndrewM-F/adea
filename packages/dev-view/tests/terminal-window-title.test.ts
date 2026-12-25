import { describe, expect, test } from 'bun:test'

import { createEffect, createRoot, flush } from 'solid-js'
import { WINDOW_TITLE_MAX_LENGTH, windowTitleDetail } from '../src/terminal/window-title'
import {
  reportTerminalCommand,
  reportTerminalForeground,
  reportTerminalTitle,
  runningTerminalDetail,
} from '../src/terminal/running-agents'

const neovim = ['Neovim', 'neovim', 'nvim']

describe('windowTitleDetail', () => {
  test("Vim's default title is the file, without its folder, modified mark or app name", () => {
    expect(windowTitleDetail('main.ts (~/src/app) - NVIM', neovim)).toBe('main.ts')
    expect(windowTitleDetail('main.ts + (~/src/app) - NVIM', neovim)).toBe('main.ts')
    expect(windowTitleDetail('[No Name] - NVIM', neovim)).toBeUndefined()
    expect(windowTitleDetail('NVIM', neovim)).toBeUndefined()
  })

  test('a shell that titles the command line leaves its arguments', () => {
    expect(windowTitleDetail('nvim src/main.ts', neovim)).toBe('main.ts')
    expect(windowTitleDetail('lazygit', ['lazygit', 'lazygit'])).toBeUndefined()
  })

  test('the app name goes from either end, with any separator', () => {
    expect(windowTitleDetail('Yazi: ~/src/adea', ['Yazi', 'yazi'])).toBe('adea')
    expect(windowTitleDetail('btop — Processes', ['btop'])).toBe('Processes')
    expect(windowTitleDetail('Inbox (aerc)', ['aerc'])).toBe('Inbox')
    expect(windowTitleDetail('Helix | lib.rs', ['Helix', 'hx'])).toBe('lib.rs')
  })

  test("an agent's task is kept, its spinner or status glyph dropped", () => {
    const claude = ['Claude Code', 'claude-code', 'claude']
    expect(windowTitleDetail('✳ Fix the login redirect', claude)).toBe('Fix the login redirect')
    expect(windowTitleDetail('⠋ Claude Code', claude)).toBeUndefined()
    expect(windowTitleDetail('✳ Claude Code', claude)).toBeUndefined()
  })

  test("a shell's default title says nothing more", () => {
    expect(windowTitleDetail('amf@omarchy: ~/Projects', ['make'])).toBeUndefined()
    expect(windowTitleDetail('amf@omarchy ~', ['make'])).toBeUndefined()
    expect(windowTitleDetail('MINGW64:/c/work', ['make'])).toBeUndefined()
    expect(windowTitleDetail('', neovim)).toBeUndefined()
    expect(windowTitleDetail(undefined, neovim)).toBeUndefined()
    expect(windowTitleDetail(' \u0007 ', neovim)).toBeUndefined()
  })

  test('control and direction-override characters never reach a label; long titles are cut', () => {
    expect(windowTitleDetail('a‮b\u0000c', [])).toBe('a b c')
    const long = windowTitleDetail('word '.repeat(40), [])!
    expect(long.length).toBe(WINDOW_TITLE_MAX_LENGTH)
    expect(long.endsWith('…')).toBe(true)
  })

  test('a name with regex characters matches literally', () => {
    expect(windowTitleDetail('c++ main.cpp', ['c++'])).toBe('main.cpp')
    expect(windowTitleDetail('cxx main.cpp', ['c++'])).toBe('cxx main.cpp')
  })
})

/** A pane's program sets its title, and what reads it runs again. */
const show = (title: string) => {
  reportTerminalTitle('t-spin', title)
  flush()
}

describe('runningTerminalDetail', () => {
  test("a running app's title shows; an idle prompt's does not", () => {
    reportTerminalTitle('t-title', 'main.ts (~/src) - NVIM')
    expect(runningTerminalDetail('t-title')).toBeUndefined()
    reportTerminalCommand('t-title', 'nvim main.ts')
    expect(runningTerminalDetail('t-title')).toBe('main.ts')
    reportTerminalTitle('t-title', undefined)
    expect(runningTerminalDetail('t-title')).toBeUndefined()
    reportTerminalCommand('t-title', undefined)
  })

  test("an alias's foreground app names what to strip", () => {
    reportTerminalCommand('t-alias', 'v')
    reportTerminalForeground('t-alias', 'nvim')
    reportTerminalTitle('t-alias', 'notes.md - NVIM')
    expect(runningTerminalDetail('t-alias')).toBe('notes.md')
    reportTerminalTitle('t-alias', undefined)
    reportTerminalForeground('t-alias', undefined)
    reportTerminalCommand('t-alias', undefined)
  })

  test('a spinner turning in a title redraws nothing', () => {
    reportTerminalCommand('t-spin', 'claude')
    let reads = 0
    const dispose = createRoot((end) => {
      createEffect(
        () => {
          reads++
          return runningTerminalDetail('t-spin')
        },
        () => {}
      )
      return end
    })
    show('⠋ Fixing the login')
    expect(runningTerminalDetail('t-spin')).toBe('Fixing the login')
    const settled = reads
    for (const frame of '⠙⠹⠸✳⠋') show(`${frame} Fixing the login`)
    expect(reads).toBe(settled)
    show('⠙ Running the tests')
    expect(reads).toBe(settled + 1)
    expect(runningTerminalDetail('t-spin')).toBe('Running the tests')
    dispose()
    reportTerminalTitle('t-spin', undefined)
    reportTerminalCommand('t-spin', undefined)
  })
})
