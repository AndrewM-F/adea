import { AgentHqApiClient } from '@adea-ai/api-client'
import { afterEach, describe, expect, test } from 'bun:test'

import { localAgentServesWorkspace, routeDesktopWorkspace } from '../src/lib/desktop-local-agent'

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

/** The shell answers every request, and writes down what it was asked. */
function shell() {
  const asked: unknown[] = []
  globalThis.window = {
    __adeaDesktop: {
      invoke: async (cmd: string, { path, body }: { path: string; body: unknown }) => {
        asked.push([cmd, path, body])
        return { handled: true, status: 200, body: { ok: { on: true, state: 'ready' } } }
      },
    },
  } as never
  return asked
}
const client = () =>
  new AgentHqApiClient({
    baseUrl: 'http://127.0.0.1',
    fetch: (() => Promise.reject(new Error('nothing of Roam goes to Adea'))) as never,
  })

describe("this computer's Pi Roam in a workspace", () => {
  const before = globalThis.window
  afterEach(() => {
    globalThis.window = before
  })
  for (const [name, signedIn, deviceLocal] of [
    ['signed out', false, true],
    ['signed in, on this Mac', true, true],
    ["signed in, on Adea's workspace", true, false],
  ] as const) {
    test(`is asked and turned off through the shell: ${name}`, async () => {
      const asked = shell()
      const api = client()
      const stop = routeDesktopWorkspace(api, { workspaceId: 'w', signedIn, deviceLocal })
      expect(await api.roamHost('w', 'apply')).toEqual({ on: true, state: 'ready' })
      expect(asked).toEqual([
        ['local_agent_request', '/v1/workspaces/w/roam/host', { action: 'apply' }],
      ])
      expect(api.hasLocalAgent('w')).toBe(!signedIn || deviceLocal)
      stop()
      await expect(api.roamHost('w', 'status')).rejects.toMatchObject({ code: 'off' })
      expect(asked).toHaveLength(1)
    })
  }

  test('stays reachable when the route is set again before the last one is undone', async () => {
    shell()
    const api = client()
    const route = (workspaceId: string, signedIn: boolean) =>
      routeDesktopWorkspace(api, { workspaceId, signedIn, deviceLocal: false })
    const steps = [
      ['w', true],
      ['v', true],
      ['v', false],
      ['v', false],
      ['u', false],
      ['u', true],
    ] as const
    let undo: (() => void) | undefined
    for (const [workspaceId, signedIn] of steps) {
      const next = route(workspaceId, signedIn)
      undo?.()
      undo = next
      expect(await api.roamHost(workspaceId, 'status')).toMatchObject({ on: true })
      expect(api.hasLocalAgent(workspaceId)).toBe(!signedIn)
      expect(api.canLinkExternalAgents('other')).toBe(signedIn)
    }
    undo?.()
    expect(api.canLinkExternalAgents('u')).toBe(false)
  })
})
