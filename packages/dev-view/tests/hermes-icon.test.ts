// The Hermes harness is Nous Research's Hermes Agent (CLI `hermes`). thesvg's own `hermes` icon is
// the parcel carrier's blue stripes; the harness draws Nous Research's Hermes mark instead.
import { expect, test } from 'bun:test'

import subset from '../src/app-icons/thesvg-subset.json'
import { thesvgColorIcon } from '../src/harness-mark-more'

test('the Hermes harness draws Nous Research’s Hermes mark, not the parcel carrier', () => {
  expect((subset as { catalog: Record<string, unknown> }).catalog.hermes).toBe(
    'nousresearch-hermes'
  )
  for (const mode of ['light', 'dark'] as const) {
    const icon = JSON.stringify(thesvgColorIcon('hermes', mode))
    expect(icon).toContain('#2d6376')
    expect(icon).not.toContain('#0091cd')
  }
})
