// The engine over the real pipe client, against a scripted Chrome that orders its messages the
// way Chrome does: the browser session announces a target and its attach before the replies, a
// document navigation pauses at Fetch until it is continued, and a second continue of the same
// request is refused ("Invalid state for continueInterceptedRequest"). A fake view hid the bug
// where the page's own attach was taken as a frame and every paused request was continued twice.
import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPipeWebView, type PipeSpawn } from '../shell/src/dev-runtime/browser/chrome-pipe'
import { createBunWebViewLaneEngine } from '../shell/src/dev-runtime/browser/engine'
import { createBrowserLaneRegistry } from '../shell/src/dev-runtime/browser/lane-registry'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

const encoder = new TextEncoder()

type Call = { method: string; params?: Record<string, unknown>; sessionId?: string }

/** A Chrome that answers in Chrome's order. */
function orderedChrome() {
  const calls: Call[] = []
  const refusals: string[] = []
  let feed: ((chunk: Uint8Array) => void) | undefined
  const send = (message: Record<string, unknown>) =>
    queueMicrotask(() => feed?.(encoder.encode(`${JSON.stringify(message)}\0`)))
  let fetchEnabled = false
  let interception = 0
  // The paused document, and the navigate call waiting on it.
  const paused = new Map<string, { url: string; navigateId: number }>()

  const spawn: PipeSpawn = () => ({
    write(text) {
      const call = JSON.parse(text) as Call & { id: number }
      calls.push({
        method: call.method,
        ...(call.params ? { params: call.params } : {}),
        ...(call.sessionId ? { sessionId: call.sessionId } : {}),
      })
      const reply = (result: unknown) =>
        send({ id: call.id, result, ...(call.sessionId ? { sessionId: call.sessionId } : {}) })
      const refuse = (message: string) => {
        refusals.push(`${call.method}: ${message}`)
        send({ id: call.id, error: { code: -32602, message } })
      }
      switch (call.method) {
        case 'Target.createTarget':
          send({
            method: 'Target.targetCreated',
            params: { targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank' } },
          })
          return reply({ targetId: 'T1' })
        case 'Target.attachToTarget':
          // Announced from the browser session, before the reply names S1.
          send({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'S1',
              targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank', attached: true },
              waitingForDebugger: false,
            },
          })
          return reply({ sessionId: 'S1' })
        case 'Fetch.enable':
          // Each session has its own; the browser's is for the windows the page opens.
          if (call.sessionId === 'S1') fetchEnabled = true
          return reply({})
        case 'Page.navigate': {
          const url = String(call.params?.url ?? '')
          if (!fetchEnabled || url === 'about:blank') {
            reply({ frameId: 'F1', loaderId: `L-${call.id}` })
            send({
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', url } },
              sessionId: 'S1',
            })
            send({
              method: 'Page.lifecycleEvent',
              params: { name: 'load', loaderId: `L-${call.id}`, frameId: 'F1' },
              sessionId: 'S1',
            })
            return
          }
          interception += 1
          const requestId = `interception-job-${interception}.0`
          paused.set(requestId, { url, navigateId: call.id })
          send({
            method: 'Fetch.requestPaused',
            params: { requestId, resourceType: 'Document', frameId: 'F1', request: { url } },
            sessionId: 'S1',
          })
          return
        }
        case 'Fetch.continueRequest':
        case 'Fetch.failRequest':
        case 'Fetch.fulfillRequest': {
          const requestId = String(call.params?.requestId ?? '')
          const held = paused.get(requestId)
          if (!held || call.sessionId !== 'S1')
            return refuse('Invalid state for continueInterceptedRequest')
          paused.delete(requestId)
          reply({})
          if (call.method !== 'Fetch.continueRequest') {
            send({ id: held.navigateId, result: { frameId: 'F1', errorText: 'net::ERR_FAILED' } })
            return
          }
          const loaderId = `L-${held.navigateId}`
          send({ id: held.navigateId, result: { frameId: 'F1', loaderId }, sessionId: 'S1' })
          send({
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', url: held.url } },
            sessionId: 'S1',
          })
          send({
            method: 'Page.lifecycleEvent',
            params: { name: 'load', loaderId, frameId: 'F1' },
            sessionId: 'S1',
          })
          return
        }
        case 'Browser.getWindowForTarget':
          return reply({ windowId: 7 })
        case 'Page.createIsolatedWorld':
          return reply({ executionContextId: 42 })
        case 'Page.getFrameTree':
          return reply({ frameTree: { frame: { id: 'F1', url: 'about:blank' } } })
        case 'Runtime.evaluate': {
          const expression = String(call.params?.expression ?? '')
          if (expression === 'document.title') return reply({ result: { value: 'Example' } })
          if (expression === '[innerWidth, innerHeight]')
            return reply({ result: { value: [1280, 800] } })
          return reply({ result: { type: 'undefined' } })
        }
        default:
          return reply({})
      }
    },
    read(onChunk) {
      feed = onChunk
    },
    kill() {},
  })
  return { calls, refusals, spawn }
}

describe('the engine over the pipe client', () => {
  test('navigate continues the paused document exactly once and lands', async () => {
    const chrome = orderedChrome()
    const engine = createBunWebViewLaneEngine({
      dataDir: join(tmpdir(), 'adea-engine-pipe-test'),
      resolveExecutable: async () => '/chrome',
      webViewFactory: (options) => createPipeWebView(options, { spawn: chrome.spawn, env: {} }),
    })
    const lanes = createBrowserLaneRegistry()
    const lane = lanes.create({ scope, runtimeSessionId: 'session-1', kind: 'task_owned' })
    try {
      const result = await engine.navigate(lane, 'https://example.test/', {
        admitHop: async (url: string) => ({
          allowed: true as const,
          normalizedUrl: url,
          pinnedAddresses: [{ address: '93.184.216.34', family: 4 as const }],
        }),
      })
      expect(result).toMatchObject({ finalUrl: 'https://example.test/' })
      expect(chrome.refusals).toEqual([])
      const continues = chrome.calls.filter((call) => call.method === 'Fetch.continueRequest')
      expect(continues).toHaveLength(1)
      expect(continues[0]).toMatchObject({ sessionId: 'S1' })
      // The page session is the page's: the engine never prepared it as a frame.
      expect(
        chrome.calls.filter(
          (call) => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'S1'
        ).length
      ).toBeLessThanOrEqual(1)
    } finally {
      engine.close(lane)
    }
  })
})
