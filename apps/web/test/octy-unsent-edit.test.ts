// The messages waiting for a network, above the composer: the one on its way is no longer offered to
// edit, or its text would come back to the composer while it is also sent.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const message = (bodyText: string) => ({
  workspaceId: 'workspace-1',
  channelId: 'channel-1',
  machineId: null,
  queuedAt: Date.now(),
  submission: { bodyText, artifactIds: [], mentions: [], idempotencyKey: `key:${bodyText}` },
})
let dequeued: Array<Promise<void>> = []
let kept: Array<ReturnType<typeof message>> = []
mock.module('../src/lib/offline/current', () => ({
  outboxChanges: () => 0,
  offlineStore: () => ({
    unsent: async () => [...kept],
    readDraft: async () => undefined,
    saveDraft: async () => undefined,
    dequeue: async (key: string) => {
      await dequeued.shift()
      kept = kept.filter(({ submission }) => submission.idempotencyKey !== key)
    },
  }),
}))

const { createComponent, render } = await import('@solidjs/web')
const { UnsentMessages, useUnsentMessages } =
  await import('../src/components/remote/offline/unsent-messages')

let dispose: (() => void) | undefined
beforeEach(() => {
  dequeued = []
  kept = [message('First'), message('Second')]
})
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount() {
  let unsent!: ReturnType<typeof useUnsentMessages>
  dispose = render(() => {
    unsent = useUnsentMessages(
      { workspaceId: 'workspace-1', channelId: 'channel-1' },
      () => true,
      () => true
    )
    return createComponent(UnsentMessages, {
      get messages() {
        return unsent.waiting()
      },
      onEdit: unsent.backToDraft,
    })
  }, document.body)
  return unsent
}

const offered = () =>
  [...document.querySelectorAll('li, [role="listitem"]')].map((row) => row.textContent)

test('a waiting message that is being sent is not offered to edit', async () => {
  const unsent = mount()
  await settle()
  expect(unsent.submission()?.submission.bodyText).toBe('First')
  expect(offered()).toEqual([expect.stringContaining('Second')])

  // Not sent after all, the server answering with trouble of its own: it waits again, first.
  expect(unsent.failed(new Error('network'))).toBe(true)
  await settle()
  expect(offered()).toEqual([expect.stringContaining('First'), expect.stringContaining('Second')])
})

test('editing one waiting message leaves the one being sent alone', async () => {
  const unsent = mount()
  await settle()
  const first = unsent.submission()
  document.querySelector('button')!.click()
  await settle()
  expect(offered()).toEqual([])
  // Another object would send it a second time.
  expect(unsent.submission()).toBe(first)
})

test('a message taken back just as the one before it arrives is not sent as well', async () => {
  const unsent = mount()
  await settle()
  // The browser's database takes them off one after the other.
  const removals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  dequeued = removals.map(({ promise }) => promise)
  unsent.settled()
  document.querySelector('button')!.click()
  removals[0]!.resolve()
  await settle()
  expect(unsent.submission()).toBeUndefined()
  removals[1]!.resolve()
  await settle()
  expect(unsent.submission()).toBeUndefined()
  expect(offered()).toEqual([])
})
