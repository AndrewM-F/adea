// What a paste into the Dev chat composer keeps: a picture is attached, and copied cells or slides,
// which carry a picture of themselves beside their text, stay text.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatComposer } = await import('../src/chat/chat-composer')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  title: 'A conversation',
  status: 'active',
  generation: 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
}

function mount() {
  const picked: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ChatComposer
          conversation={conversation as never}
          createPasteBlockId={() => 'block-1'}
          onSend={() => undefined}
          attachments={
            {
              view: () => ({ items: [] }),
              notice: () => undefined,
              pick: async (files: readonly { name: string }[]) => {
                picked.push(...files.map(({ name }) => name))
              },
            } as never
          }
        />
      ),
      host
    )
  )
  flush()
  const field = host.querySelector('textarea')!
  /** Pastes a clipboard with a picture and these texts; true when the browser inserts the text. */
  const paste = (texts: Readonly<Record<string, string>>) => {
    const event = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: {
        files: [new File(['png'], 'image.png', { type: 'image/png' })],
        types: [...Object.keys(texts), 'Files'],
        getData: (type: string) => texts[type] ?? '',
      },
    })
    field.dispatchEvent(event)
    flush()
    return !event.defaultPrevented
  }
  return { field, paste, picked }
}

test('cells copied from a spreadsheet paste as their text, not as a picture of them', () => {
  const { paste, picked } = mount()
  const inserted = paste({ 'text/plain': 'Region\tTotal', 'text/html': '<table></table>' })
  expect(picked).toEqual([])
  expect(inserted).toBe(true)
})

test('many copied cells become one paste token, without a picture beside it', () => {
  const { field, paste, picked } = mount()
  paste({ 'text/plain': 'Region\tTotal\n'.repeat(60), 'text/html': '<table></table>' })
  expect(field.value).toContain('60 lines')
  expect(picked).toEqual([])
})

test('a copied picture is attached, with or without the page or file name it came with', () => {
  const { paste, picked } = mount()
  expect(paste({})).toBe(false)
  expect(paste({ 'text/html': '<img src="https://example.com/a.png">' })).toBe(false)
  expect(paste({ 'text/plain': 'photo.png' })).toBe(false)
  expect(picked).toHaveLength(3)
})
