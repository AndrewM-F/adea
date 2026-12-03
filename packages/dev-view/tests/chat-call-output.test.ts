// What a call's output holds for its line: text, an exit code, web results, a stack trace.
import { describe, expect, test } from 'bun:test'

import {
  callExitCode,
  callOutputSources,
  callOutputText,
  firstLine,
  looksLikeStack,
} from '../src/chat/model/call-output'

const json = (value: unknown) => JSON.stringify(value, null, 2)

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
})
