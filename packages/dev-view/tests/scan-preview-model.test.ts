import { describe, expect, test } from 'bun:test'

import type { ProjectScanPage } from '@adea-ai/types/dev-runtime'

import {
  bookmarkRows,
  importBodyFor,
  scanNotice,
  scanPreviews,
} from '../src/sidebar/scan-preview-model'

const entry = (overrides: Partial<ProjectScanPage['items'][number]> = {}) => ({
  name: 'app',
  relativeDir: 'apps/app',
  manifestPath: 'apps/app/package.json',
  packageManager: 'pnpm' as const,
  languages: ['typescript'],
  suggestedScripts: ['build'],
  diagnostics: [],
  ...overrides,
})

describe('scan preview model (#398)', () => {
  test('bookmark rows flatten valid items and drop malformed ones', () => {
    const rows = bookmarkRows([
      {
        id: '00000000-0000-4000-8000-0000000000b0',
        label: 'Work',
        kind: 'directory',
        canonicalRoot: '/srv/work',
        state: 'active',
      },
      { id: 42, label: 'Broken' },
      {
        id: '00000000-0000-4000-8000-0000000000b1',
        label: 'Repo',
        kind: 'repository',
        canonicalRoot: '/srv/repo',
        state: 'stale',
      },
    ])
    expect(rows.length).toBe(2)
    expect(rows[0]).toMatchObject({ label: 'Work', state: 'active' })
    expect(rows[1]!.kind).toBe('repository')
  })

  test('duplicate previews match known project names case-insensitively', () => {
    const rows = scanPreviews(
      { items: [entry(), entry({ name: ' Tools ', relativeDir: 'tools' })] },
      ['App', 'tools']
    )
    expect(rows.map((row) => row.duplicate)).toEqual([true, true])
  })

  test('scan notices name only what the member can act on', () => {
    expect(scanNotice([])).toBeUndefined()
    expect(scanNotice(['budget_exhausted'])).toContain('stopped early')
    expect(scanNotice(['cancelled'])).toContain('cancelled')
    expect(scanNotice(['root_unreadable'])).toContain('could not be read')
    // Scanner internals are not shown: nothing in them is the member's to fix.
    expect(scanNotice(['gitignore_negation_unsupported:.', 'no_manifest:apps/.bun/(none)'])).toBe(
      undefined
    )
  })

  test('the import body binds the scanned root to the project id', () => {
    expect(importBodyFor('bookmark', '00000000-0000-4000-8000-000000000020')).toEqual({
      projectId: '00000000-0000-4000-8000-000000000020',
      rootBookmarkId: 'bookmark',
    })
  })
})
