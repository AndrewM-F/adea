// The annotations batch on its way to the chat: what a message can carry, and what stays when the
// chat does not take it.
import { afterAll, afterEach, beforeAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { BrowserAnnotation, BrowserCapture } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
const shown = (title: string) => toasts.push(title)
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: { ...realToastModule.toast, error: shown, info: shown, success: shown },
}))
const IMAGE_MODULE = '../src/browser/capture-image'
const realImageModule = { ...(await import('../src/browser/capture-image')) }
/** Each image takes all the bytes it may, as a busy page does. */
mock.module(IMAGE_MODULE, () => ({
  ...realImageModule,
  burnMarks: async (_capture: unknown, _marks: unknown, maxBytes: number) => ({
    bytes: new Uint8Array(maxBytes),
    width: 10,
    height: 10,
  }),
}))

const { createRoot } = await import('solid-js')
const { listenInsertFiles, listenInsertText } = await import('../src/insert-text')
const { createSendToChat } = await import('../src/browser/send-to-chat')
const { until } = await import('./until')

const realRects = HTMLElement.prototype.getClientRects
beforeAll(() => {
  HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList
})
afterEach(() => {
  document.body.replaceChildren()
  toasts.length = 0
})
afterAll(async () => {
  HTMLElement.prototype.getClientRects = realRects
  void mock.module(TOAST_MODULE, () => realToastModule)
  void mock.module(IMAGE_MODULE, () => realImageModule)
  await GlobalRegistrator.unregister()
})

const note = (text: string) =>
  ({ id: text, kind: 'text', x: 0.5, y: 0.5, text }) as unknown as BrowserAnnotation

/** A batch with one note on each of `views` scroll positions of one page. */
async function batch(views: number) {
  let scrollY = 0
  const { controller, dispose } = createRoot((stop) => ({
    dispose: stop,
    controller: createSendToChat({
      capture: async () =>
        ({
          page: { url: 'https://example.com/', scrollX: 0, scrollY, width: 800, height: 600 },
        }) as unknown as BrowserCapture,
      canCapture: () => true,
      pageUrl: () => 'https://example.com/',
      pageTitle: () => 'Example',
      togglePicker: () => {},
      toggleAnnotate: () => {},
    }),
  }))
  for (let view = 1; view <= views; view += 1) {
    scrollY = view * 100
    controller.annotationSubmitted(note(`note ${view}`))
    await until(() => controller.shots().length === view, 'the capture')
  }
  return { controller, dispose }
}

type Sent = { name: string; size: number; text: string }

function chatOnPage(refusal?: string) {
  const messages: Sent[][] = []
  const composer = document.createElement('div')
  for (const name of ['data-insert-text', 'data-insert-files', 'data-chat-composer'])
    composer.setAttribute(name, '')
  document.body.append(composer)
  listenInsertFiles(composer, async (files) => {
    if (refusal) return refusal
    messages.push(
      await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          size: file.size,
          text: file.name.endsWith('.md') ? new TextDecoder().decode(await file.arrayBuffer()) : '',
        }))
      )
    )
    return undefined
  })
  return messages
}

test('annotations the chat refuses stay ready to send', async () => {
  const refusal = 'A message carries up to 4 files. Send or remove one first.'
  chatOnPage(refusal)
  const { controller, dispose } = await batch(1)
  controller.sendAnnotations()
  await until(() => toasts.includes(refusal) && !controller.busy(), 'the send to end')
  expect(controller.shots()).toHaveLength(1)
  dispose()
})

test('marks on more views than one message takes go in more messages', async () => {
  const messages = chatOnPage()
  const { controller, dispose } = await batch(4)
  controller.sendAnnotations()
  await until(() => toasts.length > 0 && !controller.busy(), 'the send to end')
  expect(messages).toHaveLength(1)
  const [first] = messages
  expect(first).toHaveLength(4)
  // One message carries 256 KiB of files.
  expect(first!.reduce((total, file) => total + file.size, 0)).toBeLessThanOrEqual(256 * 1024)
  expect(first!.at(-1)!.text).toContain('note 3')
  expect(first!.at(-1)!.text).not.toContain('note 4')
  expect(toasts).toEqual([
    'Added the 3 annotations to the chat',
    '1 more is ready for your next message.',
  ])
  expect(controller.shots().map((shot) => shot.annotation.text)).toEqual(['note 4'])

  controller.sendAnnotations()
  await until(() => messages.length === 2 && !controller.busy(), 'the send to end')
  expect(messages[1]!.at(-1)!.text).toContain('note 4')
  expect(controller.shots()).toEqual([])
  dispose()
})

test('a terminal takes the notes of every view at once', async () => {
  const typed: string[] = []
  const terminal = document.createElement('div')
  terminal.setAttribute('data-insert-text', '')
  document.body.append(terminal)
  listenInsertText(terminal, (text) => typed.push(text))
  const { controller, dispose } = await batch(4)
  controller.sendAnnotations()
  await until(() => toasts.length > 0 && !controller.busy(), 'the send to end')
  expect(typed.join('')).toContain('note 4')
  expect(controller.shots()).toEqual([])
  dispose()
})
