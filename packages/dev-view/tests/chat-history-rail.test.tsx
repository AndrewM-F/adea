// The transcript's message history rail: one line per message the person sent, a jump on press,
// the arrow keys between lines, and no rail for a conversation of one message.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatTranscript } = await import('../src/chat/chat-transcript')
const { nativeClaudeTurnEvents } = await import('../src/chat/visual-fixture-data')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(() => GlobalRegistrator.unregister())

async function settle() {
  flush()
  await pause(20)
  flush()
}

function draw(events: readonly RuntimeEvent[]) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ChatTranscript events={events} resetKey="rail:1" />, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

describe('message history rail', () => {
  test('one line per message, labelled with its words, that jumps to the message', async () => {
    const jumped: string[] = []
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      jumped.push(this.getAttribute('data-anchor-id') ?? '')
    }
    const view = draw(nativeClaudeTurnEvents)
    try {
      await settle()
      const rail = view.host.querySelector('nav[aria-label="Message history"]')
      expect(rail).not.toBeNull()
      const lines = [...(rail?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
      expect(lines.length).toBe(2)
      expect(lines[0]!.getAttribute('aria-label')).toBe(
        'Jump to message 1 of 2: Why is the db package test failing? Fix it if it is a missing import.'
      )
      expect(lines[1]!.getAttribute('aria-label')).toContain('Yes, fix the import')
      // One tab stop for the whole rail.
      expect(lines.filter((line) => line.tabIndex === 0).length).toBe(1)
      // The thread keeps a gutter for the rail.
      expect(view.host.querySelector('[data-chat-column]')?.className).toContain('ps-8')

      lines[0]!.click()
      expect(jumped.at(-1)).toMatch(/:user$/)
      const target = view.host.querySelector(`[data-anchor-id="${jumped.at(-1)}"]`)
      expect(target?.textContent).toContain('Why is the db package test failing?')

      lines[0]!.focus()
      lines[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await settle()
      expect(document.activeElement).toBe(lines[1]!)
      expect(lines[1]!.tabIndex).toBe(0)
      lines[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      await settle()
      expect(document.activeElement).toBe(lines[0]!)
    } finally {
      HTMLElement.prototype.scrollIntoView = original
      view.dispose()
    }
  })

  test('a conversation of one message draws no rail and keeps no gutter for it', async () => {
    const first = nativeClaudeTurnEvents.slice(0, 11)
    const view = draw(first)
    try {
      await settle()
      expect(view.host.querySelector('nav[aria-label="Message history"]')).toBeNull()
      expect(view.host.querySelector('[data-chat-column]')?.className ?? '').not.toContain('ps-8')
    } finally {
      view.dispose()
    }
  })
})
