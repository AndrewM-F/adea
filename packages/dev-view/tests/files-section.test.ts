import { describe, expect, test } from 'bun:test'

import {
  FILES_SECTION_DEFAULT,
  FILES_SECTION_STORAGE_KEY,
  readFilesSection,
} from '../src/sidebar/files-section'

const storeWith = (value: string | null) => ({
  getItem: (key: string) => (key === FILES_SECTION_STORAGE_KEY ? value : null),
  setItem: () => undefined,
})

describe('sidebar Files section', () => {
  test('starts closed on Files', () => {
    expect(readFilesSection(storeWith(null))).toEqual(FILES_SECTION_DEFAULT)
    expect(FILES_SECTION_DEFAULT).toEqual({ open: false, pane: 'files' })
  })

  test('keeps the device choice and ignores junk', () => {
    expect(readFilesSection(storeWith('{"open":false,"pane":"source_control"}'))).toEqual({
      open: false,
      pane: 'source_control',
    })
    expect(readFilesSection(storeWith('{"open":"yes","pane":"browser"}'))).toEqual(
      FILES_SECTION_DEFAULT
    )
    expect(readFilesSection(storeWith('not json'))).toEqual(FILES_SECTION_DEFAULT)
  })
})
