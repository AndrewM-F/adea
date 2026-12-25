// An opened document takes the list's place, so one whose view does not load has to give it back:
// it left an empty pane with no way back to the list.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

void mock.module('../../src/roam/document-view', () => {
  throw new TypeError('Failed to fetch dynamically imported module')
})
const { recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RoamDocuments } = await import('../../src/roam/documents')
type Connection = import('../../src/roam/documents-model').RoamDocumentsConnection

afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const row = () =>
  [...document.querySelectorAll<HTMLElement>('button')].find((node) => node.textContent === 'Plan')

test('a document whose view does not load leaves the list', async () => {
  const warn = console.warn
  console.warn = () => undefined
  const connection = {
    call: async () => null,
    watch: (_op: string, _input: unknown, handlers: { onEvent(event: unknown): void }) => {
      setTimeout(() =>
        handlers.onEvent({
          documents: [{ document: 'd1', name: 'Plan', inherited: false, writable: true }],
        })
      )
      return () => undefined
    },
  } as unknown as Connection
  const dispose = render(
    () => <RoamDocuments connection={connection} workspace="w1" />,
    document.body
  )
  await settle()
  row()!.click()
  await settle()
  expect(recordedTitles()).toContain('Couldn’t open that')
  expect(row()).toBeDefined()
  dispose()
  console.warn = warn
})
