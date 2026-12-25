// What a call's output holds for its line: text, an exit code, web results, a stack trace.
import { describe, expect, test } from 'bun:test'
import { startCpuBound } from '../../types/tests/support/cpu-time'

import {
  callExitCode,
  callOutputSearchResults,
  callOutputSources,
  callOutputText,
  firstLine,
  looksLikeStack,
} from '../src/chat/model/call-output'

const json = (value: unknown) => JSON.stringify(value, null, 2)

const cut = (value: unknown) => json(value).slice(0, 4_096)

describe('call output', () => {
  test('reads the text from a string, a stdout record or MCP content', () => {
    expect(callOutputText(json('ok\n'))).toBe('ok\n')
    expect(callOutputText(json({ stdout: 'out', stderr: 'err', exit_code: 1 }))).toBe('out\nerr')
    expect(
      callOutputText(
        json([
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ])
      )
    ).toBe('a\nb')
    expect(callOutputText(json({ rows: 3 }))).toBe(json({ rows: 3 }))
    expect(callOutputText(undefined)).toBeUndefined()
  })

  test('a command that printed nothing has empty text, not its record', () => {
    for (const nothing of [
      { stdout: '', stderr: '', exit_code: 0 },
      { stdout: '', stderr: '', interrupted: false, isImage: false },
      { content: [] },
      { content: [{ type: 'text', text: '' }] },
    ])
      expect(callOutputText(json(nothing))).toBe('')
    // Anything else it holds is still shown.
    const image = json({ content: [{ type: 'image', data: 'AAAA' }] })
    expect(callOutputText(image)).toBe(image)
    for (const more of [{ rows: [1] }, { reason: 'Denied' }]) {
      const record = json({ output: '', ...more })
      expect(callOutputText(record)).toBe(record)
    }
  })

  test('text a producer repeats in several fields is shown once', () => {
    expect(
      callOutputText(
        json({
          stdout: 'out\n',
          stderr: 'err\n',
          aggregated_output: 'out\nerr\n',
          formatted_output: 'out\nerr\n',
          exit_code: 1,
        })
      )
    ).toBe('out\nerr\n')
    expect(callOutputText(json({ stdout: 'same', output: 'same' }))).toBe('same')
  })

  test('output cut for display still reads as text', () => {
    const long = Array.from({ length: 400 }, (_, line) => `"line" ${line}`).join('\n')
    for (const value of [
      long,
      { stdout: long, stderr: '', exit_code: 0 },
      [{ type: 'text', text: long }],
      { content: [{ type: 'text', text: long }] },
    ]) {
      const text = callOutputText(cut(value))!
      expect(text.startsWith('"line" 0\n"line" 1\n')).toBe(true)
      expect(long.startsWith(text)).toBe(true)
      expect(text.length).toBeGreaterThan(3_000)
    }
    // Cut inside an escape, or before any value.
    expect(callOutputText('"a\\n\\')).toBe('a\n')
    expect(callOutputText('"a\\u00')).toBe('a')
    expect(callOutputText('{"stdout": "a", "std')).toBe('a')
    // Text that is not JSON stays as it is.
    expect(callOutputText('log "message": "hi" and\nmore')).toBe('log "message": "hi" and\nmore')
  })

  test('a list cut for display keeps only its whole results', () => {
    const list = `[{"title":"A","url":"https://a.example/one"},{"title":"B","url":"https://b.exam`
    expect(callOutputSources(list).map((source) => source.url)).toEqual(['https://a.example/one'])
    expect(
      callOutputSearchResults(`[{"path":"src/a.ts","line":3,"text":"x"},{"path":"src/b`)
    ).toEqual([{ path: 'src/a.ts', line: 3, preview: 'x' }])
  })

  test('an exit code only when the output reports one', () => {
    expect(callExitCode(json({ stdout: '', exit_code: 2 }))).toBe(2)
    expect(callExitCode(json('done'))).toBeUndefined()
  })

  test('web results are the https pages listed, with their titles and snippets', () => {
    const sources = callOutputSources(
      json({
        results: [
          { title: 'Solid', url: 'https://solidjs.com', snippet: 'A library' },
          { title: 'Plain', url: 'http://insecure.example' },
        ],
      })
    )
    expect(sources).toEqual([
      {
        id: '0:https://solidjs.com',
        title: 'Solid',
        url: 'https://solidjs.com',
        snippet: 'A library',
      },
    ])
  })

  test('a stack trace needs three frames; an alert takes the first line', () => {
    const stack = 'Error: boom\n    at a (x.ts:1:2)\n    at b (y.ts:3:4)\n    at c (z.ts:5:6)'
    expect(looksLikeStack(stack)).toBe(true)
    expect(looksLikeStack('Error: boom')).toBe(false)
    expect(firstLine('\n  Error: boom\nmore')).toBe('Error: boom')
  })

  test('output with thousands of blank lines is checked for a stack trace at once', () => {
    const stop = startCpuBound()
    expect(looksLikeStack(`start${'\n'.repeat(60_000)}end`)).toBe(false)
    expect(stop()).toBeLessThan(1_000)
    expect(looksLikeStack('E\n\n  at a (x:1)\n\n  at b (y:2)\n\n\tat c (native)')).toBe(true)
  })

  test('reads search results from grep lines, a file list or result objects, and nothing else', () => {
    expect(callOutputSearchResults(json('src/a.ts:12:const a = 1\nsrc/b.ts:3:  a()\n'))).toEqual([
      { path: 'src/a.ts', line: 12, preview: 'const a = 1' },
      { path: 'src/b.ts', line: 3, preview: '  a()' },
    ])
    expect(callOutputSearchResults(json('Found 2 files\nsrc/a.ts\nsrc/b.ts'))).toEqual([
      { path: 'src/a.ts' },
      { path: 'src/b.ts' },
    ])
    expect(
      callOutputSearchResults(json({ matches: [{ path: 'a.ts', line_number: 4, text: 'x' }] }))
    ).toEqual([{ path: 'a.ts', line: 4, preview: 'x' }])
    // Prose, or a match line beside one that is not, stays raw text.
    expect(callOutputSearchResults(json('No idea what happened here'))).toBeUndefined()
    expect(callOutputSearchResults(json('a.ts:1:x\nsomething else'))).toBeUndefined()
    expect(callOutputSearchResults(undefined)).toBeUndefined()
  })
})
