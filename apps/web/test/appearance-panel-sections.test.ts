import { expect, test } from 'bun:test'

import {
  appearancePanelTabForHash,
  appearancePanelTabForMenuChoice,
  appearancePanelTabForSection,
} from '../src/lib/appearance-panel-sections'

test('the three settings links map to the panel tabs', () => {
  expect(appearancePanelTabForSection('appearance')).toBe('global')
  expect(appearancePanelTabForSection('terminal')).toBe('terminal')
  expect(appearancePanelTabForSection('code')).toBe('code')
  expect(appearancePanelTabForSection('general')).toBeUndefined()
})

test('a settings deep link to a panel section resolves to its tab', () => {
  expect(appearancePanelTabForHash('#settings/terminal')).toBe('terminal')
  expect(appearancePanelTabForHash('#settings/code')).toBe('code')
  expect(appearancePanelTabForHash('#settings/appearance')).toBe('global')
  expect(appearancePanelTabForHash('#settings/general')).toBeUndefined()
  expect(appearancePanelTabForHash('')).toBeUndefined()
})

const page = (dropdowns: boolean) =>
  ({ querySelector: () => (dropdowns ? {} : null) }) as unknown as ParentNode

test('only a choice in the narrow dropdowns opens the panel by selection', () => {
  expect(appearancePanelTabForMenuChoice('appearance', page(true))).toBe('global')
  expect(appearancePanelTabForMenuChoice('code', page(true))).toBe('code')
  expect(appearancePanelTabForMenuChoice('top-bar', page(true))).toBeUndefined()
  // In the wide list the arrow keys select the sections they pass.
  expect(appearancePanelTabForMenuChoice('appearance', page(false))).toBeUndefined()
})
