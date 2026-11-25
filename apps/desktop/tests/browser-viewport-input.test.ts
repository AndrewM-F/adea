// The browser pane's input stream against the shell's real inbound validation: every click,
// scroll and key the pane sends is accepted on the write grant, so the stream stays open. The
// pane used to number inputs 1, 2, 3; the write grant expects byte offsets from its cursor, so
// the first click closed the stream and the page took no input after it.
import { describe, expect, test } from 'bun:test'

import { createStreamInbound } from '../shell/src/dev-runtime/channel/wire'
import {
  connectBrowserViewportStream,
  type ViewportState,
} from '../../../packages/dev-view/src/browser/browser-viewport-stream'
import type { DevStreamTransport } from '../../../packages/dev-view/src/platform'
import type { DevStreamFrame, DevStreamGrant } from '../../../packages/types/src/dev-runtime'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function grant(direction: 'read' | 'write', fromSequence: string): DevStreamGrant {
  return {
    schemaVersion: 1,
    grantId: `grant-${direction}`,
    protocol: 'browser-frames-v1',
    channelId: 'channel-1',
    scope: {},
    resource: { kind: 'browser_lane', id: 'lane-1', generation: 3 },
    direction,
    fromSequence,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxFrameBytes: 65_536,
  } as unknown as DevStreamGrant
}

function validatedHarness(fromSequence: string) {
  const verdicts: { ok: boolean; reason?: string }[] = []
  const closed: string[] = []
  const streams: DevStreamTransport = {
    connect(granted, handlers) {
      const inbound = createStreamInbound(granted)
      let open = true
      return {
        get open() {
          return open
        },
        get bufferedAmount() {
          return 0
        },
        send(frame: DevStreamFrame) {
          const verdict = inbound.accept(frame)
          verdicts.push(verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason })
          if (!verdict.ok) {
            // What the relay does on a refusal: the stream closes typed.
            open = false
            closed.push(verdict.reason)
            handlers.onFrame({
              type: 'close',
              code: verdict.closeCode,
              reason: verdict.reason,
            } as DevStreamFrame)
          }
        },
        close() {
          open = false
        },
      } as unknown as ReturnType<DevStreamTransport['connect']>
    },
  }
  const states: ViewportState[] = []
  const stream = connectBrowserViewportStream({
    laneId: 'lane-1',
    generation: 3,
    streams,
    attach: async (operation) =>
      grant(operation === 'dev.browser.attach' ? 'read' : 'write', fromSequence),
    draw: async () => true,
    setState: (state) => states.push(state),
    schedule: () => undefined,
  })
  return { stream, verdicts, closed }
}

describe('browser pane input on a validated write grant', () => {
  for (const fromSequence of ['0', '512']) {
    test(`clicks, scrolls and keys are all accepted from cursor ${fromSequence}`, async () => {
      const h = validatedHarness(fromSequence)
      await settle()
      h.stream.send({ kind: 'click', x: 120, y: 48 })
      h.stream.send({ kind: 'scroll', dx: 0, dy: 120, x: 120, y: 48 })
      h.stream.send({ kind: 'type', text: 'a' })
      h.stream.send({ kind: 'key', key: 'Enter' })
      h.stream.send({ kind: 'click', x: 4, y: 4 })
      expect(h.closed).toEqual([])
      expect(h.verdicts).toHaveLength(5)
      expect(h.verdicts.every((verdict) => verdict.ok)).toBe(true)
      h.stream.dispose()
    })
  }
})
