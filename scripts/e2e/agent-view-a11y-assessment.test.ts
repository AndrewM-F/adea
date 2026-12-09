// The Agent view audit's verdicts (#536): each rule passes what it should and names what it fails.
import { describe, expect, test } from 'bun:test'

import {
  WCAG_TAGS,
  assessFocusNotObscured,
  assessFocusVisible,
  assessKeyboard,
  assessReachability,
  assessStreamingAnnouncements,
  buildAuditArtifact,
  summarizeAxe,
} from './agent-view-a11y-assessment.mjs'

describe('axe summary', () => {
  test('counts nodes by impact and fails only on serious or critical', () => {
    const minor = summarizeAxe([
      {
        id: 'region',
        impact: 'moderate',
        help: 'h',
        nodes: [{ target: ['a'] }, { target: ['b'] }],
      },
      { id: 'x', impact: null, nodes: [] },
      { id: 'y' },
    ])
    expect(minor.counts.moderate).toBe(2)
    expect(minor.status).toBe('pass')
    expect(minor.rules[0]?.targets).toEqual([['a'], ['b']])
    const serious = summarizeAxe([{ id: 'color-contrast', impact: 'serious', nodes: [{}] }])
    expect(serious.status).toBe('fail')
    expect(serious.blocking).toBe(1)
    expect(summarizeAxe([{ id: 'c', impact: 'critical', nodes: [{}] }]).counts.critical).toBe(1)
  })
})

const stop = (key: string, name = key) => ({ key, name })

describe('keyboard', () => {
  test('passes a traversal that reaches every control and comes back around', () => {
    const result = assessKeyboard(
      [stop('a', 'Skip to content'), stop('b', 'Message runtime'), stop('c', 'Send'), stop('a')],
      ['Message runtime', 'Send', 'Skip*']
    )
    expect(result.status).toBe('pass')
    expect(result.wrapped).toBe(true)
  })

  test('names an unreached control, a trap and a traversal that never wraps', () => {
    expect(assessKeyboard([stop('a'), stop('b'), stop('a')], ['Send']).problems).toEqual([
      'Tab never reached Send',
    ])
    expect(assessKeyboard([stop('a'), stop('b'), stop('b')], []).problems).toEqual([
      'focus stopped moving at b',
    ])
    expect(assessKeyboard([stop('a'), stop('b'), stop('c')], []).problems).toEqual([
      'Tab did not come back around within the traversal budget',
    ])
    expect(assessKeyboard([], []).problems).toContain('Tab moved focus nowhere')
  })
})

describe('reachability', () => {
  test('every operable control must be a Tab stop', () => {
    expect(assessReachability([{ name: 'Send', reached: true }]).status).toBe('pass')
    const result = assessReachability([
      { name: 'Send', reached: true },
      { name: 'Copy code', reached: false },
    ])
    expect(result.status).toBe('fail')
    expect(result.skipped).toEqual(['Copy code'])
  })
})

describe('focus visible and not obscured', () => {
  test('a stop whose style changes on itself or an ancestor, or that is outlined, is visible', () => {
    const result = assessFocusVisible([
      {
        name: 'ring on ancestor',
        focused: [{ boxShadow: 'none' }, { boxShadow: 'ring' }],
        unfocused: [{ boxShadow: 'none' }, { boxShadow: 'none' }],
      },
      {
        name: 'outlined',
        focused: [{ outlineStyle: 'solid', outlineWidth: '2px' }],
        unfocused: [{ outlineStyle: 'solid', outlineWidth: '2px' }],
      },
      {
        name: 'unchanged',
        focused: [{ outlineStyle: 'none', outlineWidth: '2px', boxShadow: 'none' }],
        unfocused: [{ outlineStyle: 'none', outlineWidth: '2px', boxShadow: 'none' }],
      },
      { name: 'no ancestor record', focused: [{ boxShadow: 'ring' }], unfocused: [] },
    ])
    expect(result.status).toBe('fail')
    expect(result.withoutIndicator).toEqual(['unchanged'])
    expect(result.checked).toBe(4)
  })

  test('a stop off screen or covered is obscured', () => {
    expect(
      assessFocusNotObscured([{ name: 'ok', inViewport: true, unobstructed: true }]).status
    ).toBe('pass')
    const result = assessFocusNotObscured([
      { name: 'a', inViewport: false, unobstructed: true },
      { name: 'b', inViewport: true, unobstructed: false },
    ])
    expect(result.obscured).toEqual(['a (off screen)', 'b (covered)'])
  })
})

describe('streaming announcements', () => {
  const polite = { role: 'log', live: 'polite', text: 'streamed words' }

  test('streamed text in the polite log with the reply marked busy passes', () => {
    const result = assessStreamingAnnouncements({
      appends: 3,
      mutations: [polite, { role: 'log', live: null, text: '' }],
      busyWhileStreaming: true,
      finalTextInLog: true,
    })
    expect(result.status).toBe('pass')
    expect(result.announcedChanges).toBe(1)
  })

  test('an assertive region, an alert, no busy mark and a missing reply each fail', () => {
    const result = assessStreamingAnnouncements({
      appends: 2,
      mutations: [
        { role: 'status', live: 'assertive', text: 'interrupt' },
        { role: 'alert', live: null, text: 'alert' },
      ],
      busyWhileStreaming: false,
      finalTextInLog: false,
    })
    expect(result.status).toBe('fail')
    expect(result.assertiveChanges).toBe(2)
    expect(result.problems).toEqual([
      '2 streamed change(s) landed in an assertive region or alert',
      'the streamed text never reached the polite transcript log',
      'the reply being written was not marked busy',
      'the streamed reply never appeared in the transcript',
    ])
  })

  test('nothing streamed is not a pass', () => {
    expect(
      assessStreamingAnnouncements({
        appends: 0,
        mutations: [],
        busyWhileStreaming: true,
        finalTextInLog: true,
      }).problems
    ).toEqual(['nothing was streamed', 'no streamed text reached a live region'])
  })
})

describe('the artifact', () => {
  test('passes only when every surface passes and lists what it did not cover', () => {
    const base = {
      startedAt: 's',
      completedAt: 'c',
      baseUrl: 'http://127.0.0.1:3000',
      axeVersion: '4',
    }
    const passing = buildAuditArtifact({
      ...base,
      surfaces: [{ surface: 'a', axe: summarizeAxe([]), checks: { keyboard: { status: 'pass' } } }],
    })
    expect(passing.verdict).toBe('pass')
    expect(passing.tags).toEqual(WCAG_TAGS)
    expect(passing.notCovered.length).toBeGreaterThan(0)
    const failing = buildAuditArtifact({
      ...base,
      surfaces: [
        { surface: 'a', axe: summarizeAxe([{ id: 'r', impact: 'serious', nodes: [{}] }]) },
        { surface: 'b', checks: { streaming: { status: 'fail' } } },
      ],
    })
    expect(failing.verdict).toBe('fail')
    expect(failing.failures).toEqual(['a: 1 blocking axe rule(s)', 'b: streaming fail'])
  })
})
