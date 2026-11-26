// Plugins › Skills copy and rules: badges, provenance rows, grouping, popularity, adoption, plan
// blocking and error copy, fixed without rendering.
import { expect, test } from 'bun:test'
import type { SkillInventoryEntry, SkillPlan } from '@adea-ai/types/dev-runtime'

import {
  canAdopt,
  groupSkillEntries,
  licenseLabel,
  managedHarnessesOf,
  planBlocked,
  planTitle,
  popularityLabel,
  provenanceRows,
  receiptSummary,
  reloadNotice,
  skillBadges,
  skillsErrorCopy,
} from '../../src/skills-model'

const entry = (
  overrides: Partial<SkillInventoryEntry> & { name: string }
): SkillInventoryEntry => ({
  id: 'e'.repeat(64),
  realPath: `/s/${overrides.name}`,
  linkPaths: [],
  scope: 'global',
  state: 'untracked',
  presence: { onDisk: true, managedByAdea: false, visibleTo: [], loadedInSession: 'unknown' },
  conflictsWith: [],
  warnings: [],
  ...overrides,
})

test('badges say who owns a skill, then its state', () => {
  expect(skillBadges(entry({ name: 'a' })).map((badge) => badge.label)).toEqual(['External'])
  expect(
    skillBadges(
      entry({
        name: 'a',
        state: 'modified',
        presence: {
          onDisk: true,
          managedByAdea: true,
          visibleTo: ['pi'],
          loadedInSession: 'reload-required',
        },
      })
    ).map((badge) => badge.label)
  ).toEqual(['Managed', 'Modified', 'Reload'])
})

test('provenance shows only what a record vouches for', () => {
  expect(provenanceRows(entry({ name: 'a' }))).toEqual([['Source', 'Unknown']])
  expect(
    provenanceRows(
      entry({
        name: 'a',
        digest: 'f'.repeat(64),
        provenance: {
          source: 'acme/skills',
          sourceType: 'github',
          ref: 'main',
          recordedDigest: 'f'.repeat(64),
          recordedIn: '/p/skills-lock.json',
          license: { status: 'restrictive', spdx: 'GPL-3.0' },
        },
      })
    )
  ).toEqual([
    ['Source', 'acme/skills'],
    ['Ref', 'main'],
    ['License', 'GPL-3.0 (restrictive)'],
    ['Recorded in', '/p/skills-lock.json'],
    ['Digest', 'ffffffffffff'],
  ])
  expect(licenseLabel(undefined)).toBe('Unknown license')
})

test('ADEA skills group first; same-name copies stay apart', () => {
  const groups = groupSkillEntries([
    entry({ name: 'b', realPath: '/x/b' }),
    entry({ name: 'b', realPath: '/y/b' }),
    entry({
      name: 'a',
      presence: { onDisk: true, managedByAdea: true, visibleTo: [], loadedInSession: 'unknown' },
    }),
  ])
  expect(groups.map((group) => [group.title, group.entries.map((item) => item.realPath)])).toEqual([
    ['ADEA', ['/s/a']],
    ['External', ['/x/b', '/y/b']],
  ])
})

test('harnesses an action names come from the manifest, else from what reads the entry', () => {
  expect(managedHarnessesOf(entry({ name: 'a', managedHarnesses: ['codex'] }))).toEqual(['codex'])
  expect(
    managedHarnessesOf(
      entry({
        name: 'a',
        presence: {
          onDisk: true,
          managedByAdea: true,
          visibleTo: ['claude-code', 'other:amp', 'pi'],
          loadedInSession: 'unknown',
        },
      })
    )
  ).toEqual(['pi', 'claude-code'])
})

const reads = (visibleTo: string[], managedByAdea = false) => ({
  onDisk: true,
  managedByAdea,
  visibleTo,
  loadedInSession: 'unknown' as const,
})

test('only a valid external skill a managed harness reads can be adopted', () => {
  const digest = 'f'.repeat(64)
  expect(canAdopt(entry({ name: 'a', digest, presence: reads(['pi']) }))).toBe(true)
  // Already ADEA's, read by no harness ADEA manages, invalid, or with no digest to record.
  expect(canAdopt(entry({ name: 'a', digest, presence: reads(['pi'], true) }))).toBe(false)
  expect(canAdopt(entry({ name: 'a', digest, presence: reads(['other:amp']) }))).toBe(false)
  expect(canAdopt(entry({ name: 'a', digest, state: 'invalid', presence: reads(['pi']) }))).toBe(
    false
  )
  expect(canAdopt(entry({ name: 'a', presence: reads(['pi']) }))).toBe(false)
  expect(
    canAdopt(
      entry({
        name: 'a',
        digest,
        presence: { ...reads(['pi']), onDisk: false },
      })
    )
  ).toBe(false)
})

test('popularity is a count, never a trust signal', () => {
  const hit = { id: 'x', name: 'x', source: 'a/b', sourceKind: 'github' as const, url: 'u' }
  expect(popularityLabel(hit)).toBeUndefined()
  expect(popularityLabel({ ...hit, installs: 999 })).toBe('999 installs')
  expect(popularityLabel({ ...hit, installs: 1500 })).toBe('1.5k installs')
  expect(popularityLabel({ ...hit, installs: 2_000_000 })).toBe('2M installs')
})

const plan = (overrides: Partial<SkillPlan>): SkillPlan => ({
  planId: 'p',
  action: 'install',
  scope: 'global',
  harnesses: ['pi'],
  alsoVisibleTo: [],
  skills: [{ name: 'review', targetPath: '/s/review', hasScripts: false }],
  writes: [],
  conflicts: [],
  reloadRequired: [],
  warnings: [],
  expiresAt: '2026-11-20T10:10:00Z',
  ...overrides,
})

test('a plan is blocked by a conflict without choices or an unanswered modified one', () => {
  expect(planTitle(plan({}))).toBe('Install review')
  expect(planTitle(plan({ action: 'adopt' }))).toBe('Adopt review')
  expect(planBlocked(plan({}))).toBe(false)
  const modified = {
    path: '/s/review',
    kind: 'modified' as const,
    reason: 'Changed',
    choices: ['keep-local' as const, 'replace' as const],
  }
  expect(planBlocked(plan({ conflicts: [modified] }))).toBe(true)
  expect(planBlocked(plan({ conflicts: [modified], resolution: 'replace' }))).toBe(false)
  expect(
    planBlocked(plan({ conflicts: [{ path: '/s/x', kind: 'external', reason: 'x', choices: [] }] }))
  ).toBe(true)
  expect(reloadNotice(plan({ reloadRequired: ['claude-code'] }))).toBe(
    'Restart Claude Code sessions to load the change.'
  )
})

test('receipts and errors have fixed copy', () => {
  const base = { written: [], removed: [], lockWritten: false, manifestWritten: false }
  expect(receiptSummary({ ...base, status: 'applied', failures: [] })).toBe('Done.')
  expect(
    receiptSummary({
      ...base,
      status: 'rolled-back',
      failures: [{ path: '/x', code: 'cancelled', message: 'cancelled' }],
    })
  ).toBe('Cancelled. Nothing changed.')
  expect(skillsErrorCopy('offline')).toBe('Offline. You can still preview a local folder.')
  expect(skillsErrorCopy('rate-limited', 1200)).toBe('Too many searches. Try again in 2 s.')
  expect(skillsErrorCopy('stale-plan')).toBe('Something changed. Review again.')
  expect(skillsErrorCopy('nope')).toBe('Something went wrong.')
})
