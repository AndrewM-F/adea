import { describe, expect, test } from 'bun:test'
import { startCpuBound } from '../../../types/tests/support/cpu-time'

import {
  isPlaceholderStatValue,
  settleReplyFigures,
  UNCHECKED_STAT_VALUE,
} from '../../src/reply-figures'

const fence = (language: string, body: string) => ['```' + language, body, '```'].join('\n')

describe('settleReplyFigures', () => {
  test('a long line that opens and closes its own fence is read in no noticeable time', () => {
    const inline = `\`\`\`json${'{"a":1},'.repeat(12_000)}\`\`\``
    const tildes = `${'~'.repeat(20_000)}\``
    const spaces = `\`\`\`${' '.repeat(50_000)}\``
    const stop = startCpuBound()
    expect(settleReplyFigures(spaces)).toBe(spaces)
    expect(settleReplyFigures(inline)).toBe(inline)
    expect(settleReplyFigures(tildes)).toBe(tildes)
    expect(stop()).toBeLessThan(1_000)
  })

  test('a stat that only says "checking..." reads as not checked (Dec 20 omarchy reply)', () => {
    const reply = [
      'Here is what I can do:',
      '',
      fence(
        'stats',
        JSON.stringify([
          { label: 'Machines connected', value: 'checking...', tone: 'neutral' },
          { label: 'Tools', value: '4' },
        ])
      ),
      '',
      '- answer questions',
    ].join('\n')
    const settled = settleReplyFigures(reply)
    const body = settled.split('\n')[3]!
    expect(JSON.parse(body)).toEqual([
      { label: 'Machines connected', value: UNCHECKED_STAT_VALUE },
      { label: 'Tools', value: '4' },
    ])
    expect(settled.startsWith('Here is what I can do:\n\n```stats\n')).toBe(true)
    expect(settled.endsWith('```\n\n- answer questions')).toBe(true)
  })

  test('the `{ items }` form and the stat aliases are settled too', () => {
    const settled = settleReplyFigures(
      fence('KPI', JSON.stringify({ items: [{ label: 'Machines', value: 'Loading…' }] }))
    )
    expect(JSON.parse(settled.split('\n')[1]!)).toEqual({
      items: [{ label: 'Machines', value: UNCHECKED_STAT_VALUE }],
    })
  })

  test('a reply without a placeholder is returned as the same string', () => {
    const reply = [
      fence('stats', '[{"label":"Tests","value":"1,240","delta":"+12","tone":"up"}]'),
      fence('json', '[{"label":"Machines connected","value":"checking..."}]'),
      fence('stats', 'not json, still drawn as code'),
    ].join('\n\n')
    expect(settleReplyFigures(reply)).toBe(reply)
    expect(settleReplyFigures('plain text, checking...')).toBe('plain text, checking...')
  })

  test('a stats fence that never closes is left alone', () => {
    const reply = '```stats\n[{"label":"Machines","value":"checking..."}]'
    expect(settleReplyFigures(reply)).toBe(reply)
  })

  test('a fence after a settled one is still read as a fence', () => {
    const reply = [
      fence('stats', '[{"label":"A","value":"..."}]'),
      fence('stats', '[{"label":"B","value":"fetching…"}]'),
    ].join('\n')
    const lines = settleReplyFigures(reply).split('\n')
    expect(JSON.parse(lines[1]!)[0].value).toBe(UNCHECKED_STAT_VALUE)
    expect(JSON.parse(lines[4]!)[0].value).toBe(UNCHECKED_STAT_VALUE)
  })
})

describe('isPlaceholderStatValue', () => {
  test.each([
    'checking...',
    'Checking…',
    'Checking',
    'loading machines...',
    'Pending…',
    '...',
    '…',
    'TBD',
  ])('%p only says work is under way', (value) => {
    expect(isPlaceholderStatValue(value)).toBe(true)
  })

  test.each([
    '3',
    '0',
    'Pending',
    'Waiting',
    'Unknown',
    'None',
    'n/a',
    '',
    'Healthy',
    'checking 3 of 5 hosts and more',
  ])('%p is a value', (value) => {
    expect(isPlaceholderStatValue(value)).toBe(false)
  })

  test('a number is a value', () => {
    expect(isPlaceholderStatValue(3)).toBe(false)
  })
})
