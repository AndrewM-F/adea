import { expect, test } from 'bun:test'
import { createRoot } from 'solid-js'

import { provideAppCommands } from '../../src/app-commands'

test('the workspace may name its apps while it renders', () => {
  // A development build of Solid throws on a write from a component that the signal does not allow,
  // which left "Unable to open ADEA" in place of the whole workspace.
  expect(() =>
    createRoot((dispose) => {
      provideAppCommands(() => [])
      dispose()
    })
  ).not.toThrow()
})
