import { describe, expect, test } from 'bun:test'

import { bookmarkRows, importBodyFor } from '../src/sidebar/scan-preview-model'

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

  test('the import body binds the scanned root to the project id', () => {
    expect(importBodyFor('bookmark', '00000000-0000-4000-8000-000000000020')).toEqual({
      projectId: '00000000-0000-4000-8000-000000000020',
      rootBookmarkId: 'bookmark',
    })
  })
})
