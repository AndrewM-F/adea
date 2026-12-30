// The transcript's message history rail: one line per message the person sent, a jump on press,
// the arrow keys between lines, and no rail for a conversation of one message.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ChatHistoryRail } = await import('../src/chat/chat-history-rail')
const { ChatTranscript } = await import('../src/chat/chat-transcript')
const { fixtureEvent, nativeClaudeTurnEvents } = await import('../src/chat/visual-fixture-data')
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

const at = (top: number, height: number) => () => ({ top, height }) as DOMRect

const tooltipPreviewText = () =>
  document.querySelector('[role="tooltip"]:not([hidden])')?.textContent ?? ''

const railLine = (key: string, reply: string) => ({
  key,
  kind: 'message' as const,
  target: { attribute: 'data-anchor-id' as const, value: key },
  text: `Message ${key}`,
  reply,
})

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

  test('a line keeps the words as they were written, and an emoji at the cut stays whole', async () => {
    const long = `${'a'.repeat(278)}😀 and more words after the cut`
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => (
        <ChatHistoryRail
          items={() =>
            ['Rename user_id in *.ts if #ids > 3, C# too', long].map((text, index) => ({
              key: `${index}`,
              kind: 'message' as const,
              target: { attribute: 'data-anchor-id' as const, value: `${index}` },
              text,
            }))
          }
          scroller={() => undefined}
        />
      ),
      host
    )
    try {
      await settle()
      const labels = [...host.querySelectorAll('button')].map((line) =>
        line.getAttribute('aria-label')
      )
      expect(labels[0]).toBe('Jump to message 1 of 2: Rename user_id in *.ts if #ids > 3, C# too')
      expect(labels[1]).toBe(`Jump to message 2 of 2: ${'a'.repeat(278)}…`)
    } finally {
      dispose()
      host.remove()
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

  test('a reply being written keeps the focus on its message’s line', async () => {
    const [items, setItems] = createSignal([railLine('a', 'Done.'), railLine('b', 'Look')])
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <ChatHistoryRail items={items} scroller={() => undefined} />, host)
    try {
      await settle()
      const last = [...host.querySelectorAll('button')].at(-1)!
      last.focus()
      setItems([items()[0]!, railLine('b', 'Looking at the tests')])
      await settle()
      expect(document.activeElement === last).toBe(true)
    } finally {
      dispose()
      host.remove()
    }
  })

  test('a long thread marks the message being read with one search of the thread per frame', async () => {
    const host = document.createElement('div')
    const scroller = document.createElement('div')
    document.body.append(host, scroller)
    let scrolled = 0
    scroller.getBoundingClientRect = at(0, 1000)
    Object.defineProperties(scroller, {
      scrollHeight: { value: 40_000 },
      clientHeight: { value: 1000 },
      scrollTop: { get: () => scrolled },
    })
    // Every message is 100 px tall; the third is not on the page.
    const items = Array.from({ length: 400 }, (_, index) => ({
      key: `turn-${index}`,
      kind: 'message' as const,
      target: { attribute: 'data-anchor-id' as const, value: `turn-${index}` },
      text: `Message ${index}`,
    }))
    let rects = 0
    for (const [index, item] of items.entries()) {
      if (index === 2) continue
      const element = document.createElement('div')
      element.setAttribute('data-anchor-id', item.key)
      element.getBoundingClientRect = () => {
        rects++
        return at(index * 100 - scrolled, 100)()
      }
      scroller.append(element)
    }
    let searches = 0
    const search = scroller.querySelectorAll.bind(scroller)
    scroller.querySelectorAll = ((selector: string) => {
      searches++
      return search(selector)
    }) as typeof scroller.querySelectorAll
    const dispose = render(
      () => <ChatHistoryRail items={() => items} scroller={() => scroller} />,
      host
    )
    const current = () => host.querySelector('[data-current]')?.getAttribute('aria-label')
    const scrollTo = async (top: number) => {
      scrolled = top
      searches = rects = 0
      scroller.dispatchEvent(new Event('scroll'))
      await settle()
    }
    try {
      await settle()
      // The reading line is 300 px down the box.
      expect(current()).toContain('Message 3')
      await scrollTo(20_000)
      expect(current()).toContain('Message 203')
      expect(searches).toBe(1)
      expect(rects).toBeLessThan(12)
      await scrollTo(39_000)
      expect(current()).toContain('Message 399')
      // A message above the reading line that is not on the page is passed over.
      await scrollTo(-50)
      expect(current()).toContain('Message 1')
    } finally {
      dispose()
      host.remove()
      scroller.remove()
    }
  })
  test('a streamed reply updates its open preview without a rail search per token', async () => {
    const base = [
      fixtureEvent('1', 'turn.user_input', { text: 'First question.' }, 'rail-u1'),
      fixtureEvent('2', 'turn.assistant_message', { text: 'First answer.' }, 'rail-a1'),
      fixtureEvent('3', 'turn.user_input', { text: 'Second question.' }, 'rail-u2'),
      fixtureEvent('4', 'turn.assistant_delta', { text: 'Streaming ' }, 'rail-d1'),
    ]
    const [events, setEvents] = createSignal(base)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <ChatTranscript events={events()} resetKey="rail:stream" running detail="detailed" />,
      host
    )
    try {
      await settle()
      const scroller = host.querySelector<HTMLElement>('[aria-label="Conversation transcript"]')!
      const rail = host.querySelector<HTMLElement>('[data-chat-history-rail]')!
      const buttons = [...rail.querySelectorAll<HTMLButtonElement>('button')]
      const labels = buttons.map((button) => button.getAttribute('aria-label'))
      expect(labels).toEqual([
        'Jump to message 1 of 2: First question.',
        'Jump to message 2 of 2: Second question.',
      ])
      const second = buttons[1]!
      second.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
      second.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
      flush()
      await pause(1_000)
      flush()
      expect(tooltipPreviewText()).toContain('Streaming')
      // Measure the rail's thread search from here: a streamed token must not
      // rebuild the rail array and schedule the geometry pass.
      let searches = 0
      const original = scroller.querySelectorAll.bind(scroller)
      scroller.querySelectorAll = ((selector: string) => {
        searches += 1
        return original(selector)
      }) as typeof scroller.querySelectorAll
      const reply = fixtureEvent(
        '5',
        'turn.assistant_delta',
        { text: 'reply without a rail rebuild.' },
        'rail-d2'
      )
      setEvents([...events(), reply])
      flush()
      await pause(40)
      flush()
      expect(tooltipPreviewText()).toContain('Streaming reply without a rail rebuild.')
      expect(searches).toBe(0)
      expect([...rail.querySelectorAll<HTMLButtonElement>('button')]).toEqual(buttons)
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(labels)
    } finally {
      dispose()
      host.remove()
    }
  })
})
