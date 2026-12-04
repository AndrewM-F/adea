// The chat input Agent view and Dev chat share: one region around the design system's chat
// composer, plain for Agent view and with paste tokens for Dev chat, sending through one callback.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { CHAT_INPUT_FRAME_CLASS, ChatInput } = await import('../src/chat/chat-input')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const mount = (element: () => ReturnType<typeof ChatInput>) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(element, host))
  flush()
  return host
}

test('a plain input is a named region with the toolbar slots, sending the typed text', async () => {
  const sent: string[] = []
  const host = mount(() => (
    <ChatInput
      label="Message composer"
      dataset={{ 'data-host': 'agent' }}
      value="Plan the launch"
      onValueChange={() => {}}
      onSubmit={(input) => {
        sent.push(`${input.action}:${input.text}:${input.blocks.length}`)
      }}
      leadingActions={<span data-testid="start" />}
      trailingActions={<span data-testid="end" />}
      footer={<p data-testid="footer" />}
    />
  ))
  const region = host.querySelector('section[aria-label="Message composer"]')!
  expect(region.getAttribute('data-host')).toBe('agent')
  expect(region.querySelector('[data-slot="paste-token-mirror"]')).toBeNull()
  expect(region.querySelector('[data-testid="start"]')).not.toBeNull()
  expect(region.querySelector('[data-testid="end"]')).not.toBeNull()
  // The footer line sits under the box in the box's own frame, so its edges match the input's.
  const footer = region.lastElementChild
  expect(footer?.getAttribute('data-slot')).toBe('chat-input-footer')
  expect(footer?.className).toBe(CHAT_INPUT_FRAME_CLASS)
  expect(footer?.firstElementChild?.getAttribute('data-testid')).toBe('footer')
  const box = region.querySelector('[data-slot="chat-composer"]')
  for (const token of CHAT_INPUT_FRAME_CLASS.split(' ')) expect(box?.classList).toContain(token)
  region.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click()
  await Promise.resolve()
  expect(sent).toEqual(['send:Plan the launch:0'])
})

test('paste tokens draw the atomic editor in the same region', () => {
  const host = mount(() => (
    <ChatInput
      label="Chat composer"
      value=""
      pasteTokens={{ blocks: [], createBlockId: () => 'block', onChange: () => {} }}
      onSubmit={() => {}}
    />
  ))
  const region = host.querySelector('section[aria-label="Chat composer"]')!
  expect(region.querySelector('[data-slot="paste-token-mirror"]')).not.toBeNull()
})
