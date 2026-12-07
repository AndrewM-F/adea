import { describe, expect, test } from 'bun:test'

import { openInFileManagerLabel, revealInFileManagerLabel } from '../src/sidebar/file-manager-label'

// #336 Q21: the row menu said "Open in Finder" on Windows.
describe('file manager labels', () => {
  test('each platform names its own file manager', () => {
    expect(openInFileManagerLabel('mac')).toBe('Open in Finder')
    expect(revealInFileManagerLabel('mac')).toBe('Reveal in Finder')
    expect(openInFileManagerLabel('windows')).toBe('Show in Explorer')
    expect(revealInFileManagerLabel('windows')).toBe('Show in Explorer')
    expect(openInFileManagerLabel('linux')).toBe('Open in file manager')
    expect(revealInFileManagerLabel('linux')).toBe('Open in file manager')
  })
})
