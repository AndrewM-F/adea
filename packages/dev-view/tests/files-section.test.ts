import { describe, expect, test } from 'bun:test'

import {
  FILES_SECTION_DEFAULT,
  FILES_SECTION_STORAGE_KEY,
  LEGACY_FILES_SECTION_STORAGE_KEY,
  filesSectionWorktreeId,
  readFilesSection,
} from '../src/sidebar/files-section'

const storeWith = (value: string | null, legacy: string | null = null) => ({
  getItem: (key: string) =>
    key === FILES_SECTION_STORAGE_KEY
      ? value
      : key === LEGACY_FILES_SECTION_STORAGE_KEY
        ? legacy
        : null,
  setItem: () => undefined,
})

describe('sidebar Files section', () => {
  test('starts open on Files', () => {
    expect(readFilesSection(storeWith(null))).toEqual(FILES_SECTION_DEFAULT)
    expect(FILES_SECTION_DEFAULT).toEqual({ open: true, pane: 'files' })
  })

  test('opens once for a device that saved the old closed default, keeping its pane', () => {
    expect(readFilesSection(storeWith(null, '{"open":false,"pane":"source_control"}'))).toEqual({
      open: true,
      pane: 'source_control',
    })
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

// Owner feedback 2026-11-28: each project is a directory, so Files follows a clicked project.
describe('the folder the Files section shows', () => {
  test('a clicked project row shows its checkout at once, over the selected session', () => {
    expect(
      filesSectionWorktreeId({
        browsedCheckoutId: 'checkout-b',
        sessionWorktreeId: 'worktree-a1',
        projectCheckoutId: 'checkout-a',
      })
    ).toBe('checkout-b')
  })

  test("a session's own worktree, else with no session the project's checkout", () => {
    expect(
      filesSectionWorktreeId({ sessionWorktreeId: 'worktree-a1', projectCheckoutId: 'checkout-a' })
    ).toBe('worktree-a1')
    // A project with no session yet: its folder, without waiting on one.
    expect(filesSectionWorktreeId({ projectCheckoutId: 'checkout-a' })).toBe('checkout-a')
    expect(filesSectionWorktreeId({})).toBeUndefined()
  })

  test('a selected session whose worktree is not known shows nothing, not the checkout', () => {
    // adea#338: the session's tools run in its own context only.
    expect(
      filesSectionWorktreeId({
        sessionSelected: true,
        sessionWorktreeId: undefined,
        projectCheckoutId: 'checkout-a',
      })
    ).toBeUndefined()
    expect(
      filesSectionWorktreeId({
        sessionSelected: true,
        sessionWorktreeId: 'worktree-a1',
        projectCheckoutId: 'checkout-a',
      })
    ).toBe('worktree-a1')
    // A clicked project row is the person browsing the project, not the session.
    expect(
      filesSectionWorktreeId({
        browsedCheckoutId: 'checkout-a',
        sessionSelected: true,
        sessionWorktreeId: undefined,
      })
    ).toBe('checkout-a')
  })
})
