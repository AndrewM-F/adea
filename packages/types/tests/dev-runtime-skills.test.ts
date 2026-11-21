import { describe, expect, test } from 'bun:test'

import {
  decodeSkillCancelResult,
  decodeSkillInventorySnapshot,
  decodeSkillPlan,
  decodeSkillPreview,
  decodeSkillReceipt,
  decodeSkillSearchResult,
  devOperationDecoders,
  devOperationDefinitions,
} from '../src/dev-runtime'

const digest = 'a'.repeat(64)
const body = (
  operation: 'dev.skills.inventory' | 'dev.skills.search' | 'dev.skills.plan',
  value: unknown
) => devOperationDecoders[operation].request(value)
const entry = {
  id: digest,
  name: 'hello',
  realPath: '/home/me/.agents/skills/hello',
  linkPaths: ['/home/me/.agents/skills/hello'],
  scope: 'global',
  digest,
  state: 'tracked',
  presence: {
    onDisk: true,
    managedByAdea: false,
    visibleTo: ['codex', 'other:Cursor', 'pi'],
    loadedInSession: 'unknown',
  },
  provenance: {
    source: 'owner/repo',
    sourceType: 'github',
    recordedDigest: digest,
    recordedIn: '/home/me/.agents/.skill-lock.json',
  },
  conflictsWith: [],
  warnings: [],
}
const snapshot = {
  entries: [entry],
  scopes: ['global'],
  truncated: false,
  warnings: [{ code: 'malformed-lock', path: '/p/skills-lock.json' }],
  observedAt: '2026-11-20T00:00:00.000Z',
}

describe('skills manager contracts', () => {
  test('an inventory keeps disk, management, visibility and session load apart', () => {
    expect(decodeSkillInventorySnapshot(snapshot)).toBe(snapshot)
    expect(() =>
      decodeSkillInventorySnapshot({
        ...snapshot,
        entries: [{ ...entry, presence: { ...entry.presence, visibleTo: ['cursor'] } }],
      })
    ).toThrow('visibleTo[0]')
    expect(() =>
      decodeSkillInventorySnapshot({ ...snapshot, entries: [{ ...entry, state: 'adopted' }] })
    ).toThrow('state')
    expect(() =>
      decodeSkillInventorySnapshot({ ...snapshot, entries: [{ ...entry, digest: 'nothex' }] })
    ).toThrow('digest')
    expect(() => decodeSkillInventorySnapshot({ ...snapshot, scopes: [] })).toThrow('scopes')
  })

  test('a missing entry carries no digest and nothing visible', () => {
    const { digest: _digest, provenance: _provenance, ...rest } = entry
    const missing = {
      ...rest,
      state: 'missing',
      linkPaths: [],
      presence: { ...entry.presence, onDisk: false, visibleTo: [] },
    }
    expect(() => decodeSkillInventorySnapshot({ ...snapshot, entries: [missing] })).not.toThrow()
  })

  test('search hits must carry an https URL and stay within 20', () => {
    const hit = {
      id: 'owner/repo/skill',
      name: 'skill',
      source: 'owner/repo',
      sourceKind: 'github',
      installs: 3,
      url: 'https://skills.sh/owner/repo/skill',
    }
    const result = {
      query: 're',
      provider: 'skills.sh',
      results: [hit],
      cached: false,
      observedAt: 'x',
    }
    expect(decodeSkillSearchResult(result)).toBe(result)
    expect(() =>
      decodeSkillSearchResult({ ...result, results: [{ ...hit, url: 'javascript:alert(1)' }] })
    ).toThrow('https')
    expect(() =>
      decodeSkillSearchResult({ ...result, results: Array.from({ length: 21 }, () => hit) })
    ).toThrow('20')
  })

  test('a preview, plan, receipt and cancel reply decode strictly', () => {
    const preview = {
      previewId: 'p1',
      source: { input: 'owner/repo', type: 'github', url: 'u', commit: 'b'.repeat(40) },
      commit: 'b'.repeat(40),
      skills: [
        {
          name: 'hello',
          path: 'skills/hello',
          digest,
          fileCount: 1,
          hasScripts: false,
          license: { status: 'unknown' },
        },
      ],
      duplicates: [],
      warnings: [],
      expiresAt: 'x',
    }
    expect(decodeSkillPreview(preview)).toBe(preview)
    expect(() => decodeSkillPreview({ ...preview, commit: 'main' })).toThrow('commit')
    const plan = {
      planId: 'q',
      previewId: 'p1',
      scope: 'project',
      projectRoot: '/p',
      harnesses: ['pi'],
      writes: [{ path: '/p/.agents/skills/hello', kind: 'create' }],
      conflicts: [],
      reloadRequired: ['pi'],
      expiresAt: 'x',
    }
    expect(decodeSkillPlan(plan)).toBe(plan)
    expect(() => decodeSkillPlan({ ...plan, harnesses: ['cursor'] })).toThrow('harnesses')
    const receipt = {
      status: 'partial',
      written: ['/p/a'],
      removed: [],
      lockWritten: false,
      manifestWritten: true,
      failures: [{ path: '/p/b', code: 'upstream', message: 'lock write failed' }],
    }
    expect(decodeSkillReceipt(receipt)).toBe(receipt)
    expect(decodeSkillCancelResult({ operationId: 'o', cancelled: true }).cancelled).toBe(true)
  })

  test('plan and apply need manage; reads need read', () => {
    expect(devOperationDefinitions['dev.skills.inventory'].capabilities).toEqual([
      'dev.harness.read',
    ])
    expect(devOperationDefinitions['dev.skills.search'].capabilities).toEqual(['dev.harness.read'])
    expect(devOperationDefinitions['dev.skills.preview'].capabilities).toEqual(['dev.harness.read'])
    expect(devOperationDefinitions['dev.skills.plan'].capabilities).toEqual(['dev.harness.manage'])
    expect(devOperationDefinitions['dev.skills.apply'].capabilities).toEqual(['dev.harness.manage'])
  })

  test('request bodies bound scopes, harnesses and queries', () => {
    expect(() => body('dev.skills.inventory', { scopes: ['project', 'global'] })).not.toThrow()
    expect(() => body('dev.skills.inventory', { scopes: ['everywhere'] })).toThrow()
    expect(() => body('dev.skills.search', { query: 'a' })).toThrow()
    expect(() => body('dev.skills.search', { query: 'react', limit: 21 })).toThrow()
    expect(() =>
      body('dev.skills.plan', {
        previewId: 'p',
        skills: [],
        harnesses: ['amp'],
        skillScope: 'global',
      })
    ).toThrow()
    expect(() =>
      body('dev.skills.plan', {
        previewId: 'p',
        skills: ['a'],
        harnesses: ['pi'],
        skillScope: 'global',
      })
    ).not.toThrow()
  })
})
