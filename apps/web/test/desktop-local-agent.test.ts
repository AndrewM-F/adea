import { describe, expect, test } from 'bun:test'

import { localAgentServesWorkspace } from '../src/lib/desktop-local-agent'

describe('which workspaces this machine serves', () => {
  test('a signed-out desktop keeps its Home on this machine', () => {
    expect(localAgentServesWorkspace({ signedIn: false, deviceLocal: true })).toBe(true)
    expect(localAgentServesWorkspace({ signedIn: false, deviceLocal: false })).toBe(true)
  })

  test('a signed-in desktop working on this Mac still writes its tasks here', () => {
    // Signed in, the cloud unreachable: Home is the machine's own, and Adea has never heard of it.
    // Sending its task board to Adea answered every create with workspace_unavailable.
    expect(localAgentServesWorkspace({ signedIn: true, deviceLocal: true })).toBe(true)
  })

  test("a signed-in desktop on Adea's workspace leaves it to Adea", () => {
    expect(localAgentServesWorkspace({ signedIn: true, deviceLocal: false })).toBe(false)
  })
})
