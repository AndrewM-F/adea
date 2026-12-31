import { describe, expect, test } from 'bun:test'
import { registerApps, settingsPageContributions, unregisterApp } from '@adea-ai/app-sdk/registry'
import { flush } from 'solid-js'
import {
  provideSettingsDeviceWorkspace,
  settingsDeviceWorkspace,
  settingsSections,
} from '../../src/settings-section'
import {
  scoreSetting,
  searchSettings,
  searchSettingsStrict,
  settingForResultId,
  settingResultId,
  settingsSearchEntries,
  settingsSectionName,
  startSettingsSearchAudit,
  stopSettingsSearchAudit,
  type SettingsSearchAudit,
  type SettingsSearchEntry,
} from '../../src/settings-search'

// Reference copy of the original scoring/search implementation: the audit path must keep matching
// it exactly for every query, including case, accents, unicode and unusual limits.
const refWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

const refSectionName = (section: string): string =>
  section === 'appearance'
    ? 'Appearance'
    : (settingsPageContributions().find((page) => page.key === section)?.label ?? section)

function refTextScore(needle: string, text: string): number {
  const haystack = text.toLowerCase()
  if (haystack === needle) return 100
  if (haystack.startsWith(needle)) return 90
  if (refWords(haystack).some((word) => word.startsWith(needle))) return 80
  if (haystack.includes(needle)) return 70
  return 0
}

function refInOrder(needle: string, text: string): boolean {
  let cursor = 0
  for (const character of text.toLowerCase()) if (character === needle[cursor]) cursor += 1
  return cursor === needle.length
}

function refScore(query: string, entry: SettingsSearchEntry): number {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return 0
  const label = Math.max(refTextScore(needle, entry.label), refTextScore(needle, entry.title))
  let keyword = 0
  for (const candidate of entry.keywords) {
    const score = refTextScore(needle, candidate)
    if (score > keyword) keyword = score
  }
  const best = Math.max(label, keyword > 0 ? keyword - 1 : 0)
  if (best > 0) return best
  if (needle.length >= 3 && refInOrder(needle, entry.label)) return 40
  return refSectionName(entry.section).toLowerCase().includes(needle) ? 20 : 0
}

function refSearchable(): SettingsSearchEntry[] {
  const onDevice = settingsDeviceWorkspace()
  const here = settingsSearchEntries.filter(
    ({ on }) => on === undefined || onDevice === undefined || (on === 'device') === onDevice
  )
  const apps = settingsPageContributions()
    .filter((page) => !(settingsSections as readonly string[]).includes(page.key))
    .flatMap((page) => {
      const entry = (id: string, label: string, keywords: readonly string[]) => ({
        id: `${page.key}.${id}`,
        section: page.key,
        label,
        title: label,
        keywords,
        flash: page.fields !== undefined,
      })
      return [
        entry('page', page.label, [page.app.name]),
        ...(page.fields ?? []).map((field) =>
          entry(`field-${field.key}`, field.label, [page.app.name])
        ),
      ]
    })
  return [...here, ...apps]
}

const refSearch = (query: string, limit = 6): readonly SettingsSearchEntry[] =>
  refSearchable()
    .map((entry) => ({ entry, score: refScore(query, entry) }))
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .slice(0, limit)
    .map(({ entry }) => entry)

const ids = (entries: readonly SettingsSearchEntry[]) =>
  entries.map((entry) => `${entry.id}|${entry.title}|${entry.section}`)

const withAudit = <value>(fn: () => value): { value: value; audit: SettingsSearchAudit } => {
  startSettingsSearchAudit()
  try {
    const value = fn()
    return { value, audit: stopSettingsSearchAudit() }
  } catch (error) {
    stopSettingsSearchAudit()
    throw error
  }
}

const withDevice = (value: boolean | undefined, fn: () => void) => {
  const previous = settingsDeviceWorkspace()
  provideSettingsDeviceWorkspace(value as boolean)
  flush()
  try {
    fn()
  } finally {
    provideSettingsDeviceWorkspace(previous as boolean)
    flush()
  }
}

describe('settings search equivalence', () => {
  test('matches the reference ranking, ordering and scores across case, accents, unicode and limits', () => {
    const appId = 'test.audit.equivalence'
    registerApps(
      [
        {
          id: appId,
          name: 'Équivalence App',
          description: 'Audit.',
          icon: () => null,
          surface: 'dev',
          layout: { sidebar: false, utilities: false },
          main: async () => () => null,
          settings: [
            { key: 'cafe', label: 'Café Ω preference', type: 'text', default: '' },
            { key: 'istanbul', label: 'İstanbul İ setting', type: 'text', default: '' },
            { key: 'sigma', label: 'ΟΣ sigma name', type: 'text', default: '' },
          ],
          settingsPages: [
            {
              id: 'custom',
              label: 'Custom Ω',
              group: 'Apps',
              icon: () => null,
              description: 'Custom',
              body: async () => () => null,
            },
          ],
        },
      ] as never,
      'installed'
    )
    try {
      const queries = [
        '',
        '   ',
        'a',
        'ab',
        'abc',
        'dark mode',
        'DARK MODE',
        '  Dark   Mode ',
        'vscode',
        'café',
        'CAFÉ',
        'cafe',
        'Ω',
        'ω',
        'İstanbul',
        'istanbul',
        'i̇stanbul',
        'ΟΣ',
        'ος',
        'é',
        'ÉQUIVALENCE',
        'custom Ω',
        'stripe',
        'zzzqqq',
        'snyc',
        'sync',
        'Relay approval',
        'workspace name',
        'appearance',
      ]
      const customEntries: SettingsSearchEntry[] = [
        {
          id: 'custom.unicode',
          section: 'custom-page',
          label: 'Café İstanbul ΟΣ',
          title: 'Café Title',
          keywords: ['Ωmega', 'ÉQUIVALENCE', 'Σ'],
          flash: true,
        },
      ]
      const limits = [undefined, 0, 1, 6, 12, 65, -1, 2.9, Number.NaN] as const
      const scoreQueries = ['name', 'cafe', 'café', 'sync', 'field', 'zzz', '  dark ', 'Ω']
      const scoredEntries = [
        ...settingsSearchEntries.filter((_, index) => index % 4 === 0),
        ...customEntries,
      ]
      withDevice(undefined, () => {
        for (const query of queries) {
          expect(ids(searchSettings(query))).toEqual(ids(refSearch(query)))
          expect(ids(searchSettingsStrict(query))).toEqual(ids(refSearchStrict(query)))
        }
        for (const query of [
          'dark mode',
          '  Dark   Mode ',
          'café',
          'İstanbul',
          'ΟΣ',
          'sync',
          'a',
        ]) {
          for (const limit of limits) {
            expect(ids(searchSettings(query, limit as never))).toEqual(
              ids(refSearch(query, limit as never))
            )
            expect(ids(searchSettingsStrict(query, limit as never))).toEqual(
              ids(refSearchStrict(query, limit as never))
            )
          }
        }
        for (const entry of scoredEntries) {
          for (const query of scoreQueries) {
            expect(scoreSetting(query, entry)).toBe(refScore(query, entry))
          }
        }
      })
      for (const device of [true, false] as const) {
        withDevice(device, () => {
          for (const query of [
            '',
            'guest links',
            'Export Home',
            'Relay approval',
            'dark mode',
            'café',
            'ΟΣ',
          ]) {
            expect(ids(searchSettings(query))).toEqual(ids(refSearch(query)))
            expect(ids(searchSettingsStrict(query))).toEqual(ids(refSearchStrict(query)))
          }
          for (const entry of scoredEntries.slice(0, 6)) {
            for (const query of ['name', 'cafe', 'sync', 'Ω']) {
              expect(scoreSetting(query, entry)).toBe(refScore(query, entry))
            }
          }
        })
      }
      expect(settingsSectionName('test-audit-equivalence-settings')).toBe('Équivalence App')
      expect(settingsSectionName('test-audit-equivalence-custom')).toBe('Custom Ω')
    } finally {
      unregisterApp(appId)
      flush()
    }
  })
})

const refTier = (score: number) => (score >= 69 ? 0 : score === 20 ? 1 : 2)

function refSearchStrict(query: string, limit = 12): readonly SettingsSearchEntry[] {
  const scored = refSearchable()
    .map((entry) => ({ entry, score: refScore(query, entry) }))
    .filter(({ score }) => score > 0)
  const best = Math.min(...scored.map(({ score }) => refTier(score)))
  return scored
    .filter(({ score }) => refTier(score) === best)
    .toSorted((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .slice(0, limit)
    .map(({ entry }) => entry)
}

describe('settings search operation bounds', () => {
  test('builds the index once, folds and parses fields once, and scans each uncached query once', () => {
    const appId = 'test.audit.large-catalog'
    const fieldCount = 300
    const fields = Array.from({ length: fieldCount }, (_, index) => ({
      key: `row-${index}`,
      label: `Audit setting ${index} — Café Ω`,
      type: 'text' as const,
      default: '',
    }))
    registerApps(
      [
        {
          id: appId,
          name: 'Audit Catalog',
          description: 'Audit.',
          icon: () => null,
          surface: 'dev',
          layout: { sidebar: false, utilities: false },
          main: async () => () => null,
          settings: fields,
        },
      ] as never,
      'installed'
    )
    try {
      const cold = withAudit(() => searchSettings('audit setting 1', 6)).audit
      expect(cold.indexBuilds).toBe(1)
      expect(cold.entryScans).toBeGreaterThanOrEqual(fieldCount)
      expect(cold.queryFolds).toBe(1)
      expect(cold.fieldFolds).toBeGreaterThan(0)
      expect(cold.wordSplits).toBe(cold.fieldFolds)
      expect(cold.scoreObjects).toBe(0)
      expect(cold.queryAllocations).toBe(2)
      expect(cold.cacheHits).toBe(0)

      // Once built, every new keystroke scans the catalog without folding/parsing fields or
      // materializing score wrappers.
      for (const query of ['audit setting 2', 'café', 'Audit Catalog', 'setting 299']) {
        const warm = withAudit(() => searchSettings(query, 6)).audit
        expect(warm.indexBuilds).toBe(0)
        expect(warm.fieldFolds).toBe(0)
        expect(warm.sectionFolds).toBe(0)
        expect(warm.wordSplits).toBe(0)
        expect(warm.queryFolds).toBe(1)
        expect(warm.entryScans).toBe(cold.entryScans)
        expect(warm.scoreObjects).toBe(0)
        expect(warm.queryAllocations).toBe(2)
        expect(warm.tieBreaks).toBeLessThanOrEqual(warm.entryScans * 6)
        expect(warm.cacheHits).toBe(0)
      }

      // Repeated queries are cache hits: no scan, fold, allocation or tie-break.
      const repeatedQuery = 'audit setting 7'
      const miss = withAudit(() => searchSettings(repeatedQuery, 6)).audit
      expect(miss.entryScans).toBe(cold.entryScans)
      expect(miss.scoreObjects).toBe(0)
      const firstResult = searchSettings(repeatedQuery, 6)
      const repeated = withAudit(() => {
        for (let index = 0; index < 20; index += 1) {
          expect(ids(searchSettings(repeatedQuery, 6))).toEqual(ids(firstResult))
        }
      }).audit
      expect(repeated.indexBuilds).toBe(0)
      expect(repeated.entryScans).toBe(0)
      expect(repeated.fieldFolds).toBe(0)
      expect(repeated.wordSplits).toBe(0)
      expect(repeated.tieBreaks).toBe(0)
      expect(repeated.scoreObjects).toBe(0)
      expect(repeated.queryAllocations).toBe(0)
      expect(repeated.cacheHits).toBe(20)
      expect(repeated.queryFolds).toBe(20)

      // Strict search follows the same bounds on its own cache key.
      const strictMiss = withAudit(() => searchSettingsStrict('audit setting 8', 12)).audit
      expect(strictMiss.indexBuilds).toBe(0)
      expect(strictMiss.fieldFolds).toBe(0)
      expect(strictMiss.wordSplits).toBe(0)
      expect(strictMiss.entryScans).toBe(cold.entryScans)
      expect(strictMiss.scoreObjects).toBe(0)
      expect(strictMiss.tieBreaks).toBeLessThanOrEqual(strictMiss.entryScans * 8)
      const strictHit = withAudit(() => searchSettingsStrict('audit setting 8', 12)).audit
      expect(strictHit.entryScans).toBe(0)
      expect(strictHit.queryAllocations).toBe(0)
      expect(strictHit.cacheHits).toBe(1)

      // Id lookup uses the index map without rebuilding or scanning.
      const entry = firstResult[0]!
      const lookup = withAudit(() => settingForResultId(settingResultId(entry))).audit
      expect(lookup.indexBuilds).toBe(0)
      expect(lookup.entryScans).toBe(0)
      expect(lookup.queryAllocations).toBe(0)
      expect(settingForResultId(settingResultId(entry))).toBe(entry)
    } finally {
      unregisterApp(appId)
      flush()
    }
    // Removing the app invalidates only the next query's index build.
    const removed = withAudit(() => searchSettings('audit setting 1', 6)).audit
    expect(removed.indexBuilds).toBe(1)
  })
})
