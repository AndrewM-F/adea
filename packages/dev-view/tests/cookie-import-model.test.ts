import { describe, expect, test } from 'bun:test'

import {
  canCommit,
  cookieCountLabel,
  cookieSourceLabel,
  filterCookieDomains,
  typedCookieDomain,
  cookieSourceState,
  importOutcomeMessage,
  previewFromPlan,
  previewSummary,
  type CookieSource,
} from '../src/browser/cookie-import-model'

const scope = {
  accountId: '11111111-1111-4111-8111-111111111111',
  actorId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  nodeId: '33333333-3333-4333-8333-333333333333',
}

function source(overrides: Partial<CookieSource> = {}): CookieSource {
  return {
    availability: 'available',
    id: 'chrome:Default',
    kind: 'chrome',
    label: 'Google Chrome · Default',
    ...overrides,
  }
}

function plan(facts: Record<string, string>, blockers: readonly { message: string }[] = []) {
  return {
    blockers: blockers.map((blocker) => ({
      ...blocker,
      code: 'plan_blocked' as const,
    })),
    digest: 'a'.repeat(64),
    expiresAt: '2026-09-25T12:05:00.000Z',
    factVersions: facts,
    id: 'plan-1',
    operation: 'dev.browser.cookieImportCommit',
    requiredApprovalIds: [],
    resource: { generation: 4, id: 'lane-1', kind: 'browser_lane' },
    scope,
    steps: [],
  }
}

describe('cookie import sources', () => {
  test('only a readable source is selectable, and each refusal carries its reason', () => {
    expect(cookieSourceState(source())).toEqual({ selectable: true, note: '' })
    expect(cookieSourceState(source({ availability: 'locked' }))).toMatchObject({
      selectable: false,
      note: expect.stringContaining('Quit it'),
    })
    expect(cookieSourceState(source({ availability: 'unsupported_format' }))).toMatchObject({
      selectable: false,
      note: expect.stringContaining('not supported'),
    })
    expect(cookieSourceState(source({ availability: 'unreadable' }))).toMatchObject({
      selectable: false,
      note: expect.stringContaining('could not be read'),
    })
  })

  test('an unsupported source says why: the host names the reason', () => {
    expect(
      cookieSourceState(source({ availability: 'unsupported', detail: 'app-bound encryption' }))
    ).toEqual({ selectable: false, note: 'Not supported: app-bound encryption.' })
    expect(cookieSourceState(source({ availability: 'unsupported' }))).toEqual({
      selectable: false,
      note: 'Not supported on this system.',
    })
  })

  test('names the browser when a source carries no label of its own', () => {
    expect(cookieSourceLabel(source())).toBe('Google Chrome · Default')
    expect(cookieSourceLabel(source({ kind: 'firefox', label: '   ' }))).toBe('Firefox')
  })
})

describe('cookie import preview', () => {
  test('projects only the plan facts the surface needs, never a value', () => {
    const preview = previewFromPlan(
      plan({
        domains: 'example.com,github.com',
        skipped: '3',
        sourceProfileId: 'chrome:Default',
        stagedRemovals: '4',
        stagedWrites: '12',
      })
    )

    expect(preview).toMatchObject({
      domains: ['example.com', 'github.com'],
      planDigest: 'a'.repeat(64),
      planId: 'plan-1',
      skipped: 3,
      stagedRemovals: 4,
      stagedWrites: 12,
    })
    expect(Object.keys(preview)).not.toContain('cookie')
    expect(previewSummary(preview)).toBe(
      '12 cookies to import · 4 cookies replaced · 3 skipped across 2 families.'
    )
  })

  test('reads a malformed or absent count as zero rather than as NaN', () => {
    const preview = previewFromPlan(plan({ domains: '', stagedWrites: 'nonsense' }))
    expect(preview.stagedWrites).toBe(0)
    expect(preview.domains).toEqual([])
    expect(previewSummary(preview)).toBe('Nothing to import from 0 selected families.')
  })

  test('states a single family and a single cookie in the singular', () => {
    const preview = previewFromPlan(plan({ domains: 'example.com', stagedWrites: '1' }))
    expect(previewSummary(preview)).toBe('1 cookie to import across 1 family.')
  })

  test('refuses a commit when the plan is stale, blocked, or stages nothing', () => {
    const now = '2026-09-25T12:00:00.000Z'
    const fresh = previewFromPlan(plan({ domains: 'example.com', stagedWrites: '5' }))
    expect(canCommit(fresh, now)).toBe(true)

    const expired = previewFromPlan(plan({ domains: 'example.com', stagedWrites: '5' }, []))
    expect(canCommit({ ...expired, expiresAt: '2026-09-25T11:59:00.000Z' }, now)).toBe(false)
    expect(canCommit({ ...expired, expiresAt: 'not a time' }, now)).toBe(false)

    const blocked = previewFromPlan(
      plan({ domains: 'example.com', stagedWrites: '5' }, [{ message: 'lane is busy' }])
    )
    expect(blocked.blockers).toEqual(['lane is busy'])
    expect(canCommit(blocked, now)).toBe(false)

    const empty = previewFromPlan(plan({ domains: 'example.com' }))
    expect(canCommit(empty, now)).toBe(false)
  })

  test('reports a rollback as an unchanged profile rather than a partial import', () => {
    expect(importOutcomeMessage({ imported: 12, rolledBack: true, skipped: 0 })).toContain(
      'Nothing changed'
    )
    expect(importOutcomeMessage({ imported: 1, rolledBack: false, skipped: 0 })).toBe(
      '1 cookie imported.'
    )
    expect(importOutcomeMessage({ imported: 9, rolledBack: false, skipped: 2 })).toBe(
      '9 cookies imported · 2 skipped.'
    )
  })
})

describe('choosing domains', () => {
  const listed = [
    { domain: 'github.com', cookies: 12 },
    { domain: 'githubusercontent.com', cookies: 1 },
    { domain: 'example.com', cookies: 3 },
  ]

  test('search keeps the listed order and matches any part of the name', () => {
    expect(filterCookieDomains(listed, 'GitHub').map((entry) => entry.domain)).toEqual([
      'github.com',
      'githubusercontent.com',
    ])
    expect(filterCookieDomains(listed, '  ')).toBe(listed)
    expect(filterCookieDomains(listed, 'nothing')).toEqual([])
  })

  test('a typed domain is a bare host, whatever was pasted', () => {
    expect(typedCookieDomain('Example.COM')).toBe('example.com')
    expect(typedCookieDomain('https://app.example.com/path?q=1')).toBe('app.example.com')
    expect(typedCookieDomain('.example.com')).toBe('example.com')
    expect(typedCookieDomain('localhost')).toBeUndefined()
    expect(typedCookieDomain('exa mple.com')).toBeUndefined()
    expect(typedCookieDomain('a..com')).toBeUndefined()
    expect(typedCookieDomain('')).toBeUndefined()
  })

  test('counts read as cookies', () => {
    expect(cookieCountLabel(1)).toBe('1 cookie')
    expect(cookieCountLabel(1200)).toBe('1,200 cookies')
  })
})
