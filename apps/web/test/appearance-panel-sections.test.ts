import { expect, test } from 'bun:test'

import {
  appearancePanelTabForHash,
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
