import { expect, test } from 'bun:test'
import { flush } from 'solid-js'

import { createRowActions } from '../../src/row-actions'

// A stand-in row: it holds the controls in `inside`, and records its attributes.
function fakeRow(inside: readonly object[]) {
  const attributes = new Set<string>()
  return {
    attributes,
    contains: (node: unknown) => inside.includes(node as object),
    setAttribute: (name: string) => attributes.add(name),
    removeAttribute: (name: string) => attributes.delete(name),
  }
}

const focusEvent = (row: object, relatedTarget: object | null) =>
  ({ currentTarget: row, relatedTarget, target: row }) as unknown as FocusEvent

test('focus moving between two controls of a row keeps its actions shown until it lands', () => {
  const options = {}
  const row = fakeRow([options])
  const actions = createRowActions()
  // Mounted, as the first focus in the row leaves it: focus-in then only clears the mark.
  actions.mount()
  flush()
  actions.onFocusOut(focusEvent(row, options))
  expect(row.attributes.has('data-row-focus-moving')).toBe(true)
  actions.onFocusIn(focusEvent(row, null))
  expect(row.attributes.has('data-row-focus-moving')).toBe(false)
})

test('focus leaving the row, or a move that never lands, leaves the actions to the hover and focus rules', async () => {
  const options = {}
  const row = fakeRow([options])
  const actions = createRowActions()
  actions.onFocusOut(focusEvent(row, {}))
  actions.onFocusOut(focusEvent(row, null))
  expect(row.attributes.size).toBe(0)
  actions.onFocusOut(focusEvent(row, options))
  expect(row.attributes.has('data-row-focus-moving')).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(row.attributes.size).toBe(0)
})
