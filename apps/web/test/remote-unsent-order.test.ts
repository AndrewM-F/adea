// Messages written without a network keep their order (adea#432).
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { UnsentMessage } from '../src/lib/offline/store'

GlobalRegistrator.register({ url: 'http://localhost/agents/ws-1/ch-1' })

let kept: UnsentMessage[] = []
const drafts = new Map<string, string>()
/** What was written to the browser's store, in order. */
const wrote: string[] = []
void mock.module('../src/lib/offline/current', () => ({
  outboxChanges: () => 0,
  offlineStore: () => ({
    unsent: async () => [...kept],
    queue: async (message: UnsentMessage) => {
      kept.push(message)
      return true
    },
    readDraft: async (key: string) => drafts.get(key),
    saveDraft: async (key: string, text: string) => {
      wrote.push(`draft ${key}`)
      if (text) drafts.set(key, text)
      else drafts.delete(key)
    },
    dequeue: async (id: string) => {
      wrote.push(`dequeue ${id}`)
      kept = kept.filter(({ submission }) => submission.idempotencyKey !== id)
    },
  }),
}))
const { createRoot, flush } = await import('solid-js')
const { publishMachineSelection } = await import('@adea-ai/workspace-ui/machine-selection')
const { reportOffline, reportOnline } = await import('../src/lib/offline/status')
const { queueUnsent, useKeptDraft, useKeptRoamDrafts, useUnsentMessages } =
  await import('../src/components/remote/offline/unsent-messages')
const { createRemoteDraft } = await import('../src/lib/remote-draft')
const { workspaceStore } = await import('@adea-ai/state')
const { attachmentsOf, keepAttachments, keptSubmissionKeys } =
  await import('@adea-ai/workspace-ui/composer-keep')

afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}
const typed = (id: string) => ({
  submission: { artifactIds: [], bodyText: id, idempotencyKey: id, mentions: [] },
})

test('a message typed while others wait goes behind them', async () => {
  let unsent!: ReturnType<typeof useUnsentMessages>
  const dispose = createRoot((stop) => {
    unsent = useUnsentMessages({ workspaceId: 'ws-1', channelId: 'ch-1' }, () => true)
    return stop
  })
  flush()
  await settle()
  // Nothing waits: it goes out at once, as always.
  expect(await unsent.hold(typed('first'))).toBe(false)
  reportOffline()
  flush()
  expect(await unsent.keep(typed('first'), new TypeError('No network'))).toBe(true)
  await settle()
  expect(await unsent.hold(typed('second'))).toBe(true)
  reportOnline()
  await settle()
  const sent: (string | undefined)[] = []
  for (let turn = 0; turn < 2; turn += 1) {
    sent.push(unsent.submission()?.submission.idempotencyKey)
    unsent.settled()
    await settle()
  }
  expect(sent).toEqual(['first', 'second'])
  expect(await unsent.hold(typed('third'))).toBe(false)
  dispose()
})

test('a message waits until the machine Octy runs on is known', async () => {
  // Reaching the machine failed on this page load, which says nothing about where Octy runs.
  const message = {
    ...typed('late'),
    workspaceId: 'ws-1',
    channelId: 'ch-1',
    machineId: 'mac',
    queuedAt: Date.now(),
  }
  kept = [message]
  let unsent!: ReturnType<typeof useUnsentMessages>
  const dispose = createRoot((stop) => {
    unsent = useUnsentMessages({ workspaceId: 'ws-1', channelId: 'ch-1' }, () => true)
    return stop
  })
  flush()
  await settle()
  await settle()
  expect(kept).toEqual([message])
  expect(unsent.submission()).toBeUndefined()
  publishMachineSelection('ws-1', {
    machines: [],
    choice: { machine: { deviceId: 'mac' } },
  } as never)
  await settle()
  expect(unsent.submission()?.submission.idempotencyKey).toBe('late')
  dispose()
})

const conversation = { workspaceId: 'ws-1', channelId: 'ch-2' }
const openComposer = () =>
  createRoot((stop) => {
    useKeptDraft(conversation)
    return stop
  })
const remoteField = (key: string) => {
  let draft!: ReturnType<typeof createRemoteDraft>
  const dispose = createRoot((stop) => {
    draft = createRemoteDraft(() => key)
    return stop
  })
  flush()
  return { draft, dispose }
}
const openChat = (session: string) => {
  let ready!: () => boolean
  const dispose = createRoot((stop) => {
    ready = useKeptRoamDrafts({ workspaceId: 'ws-1', channelId: `mac/${session}` }, session)
    return stop
  })
  flush()
  return { ready, dispose }
}
/** The page loads again: only what the browser keeps is there. */
const reload = () => {
  workspaceStore.replaceConventionalState({ drafts: {} })
  workspaceStore.getState().changeDraftAttachments('ch-2', () => [])
  flush()
}

test('a message given back joins the kept draft with its files, and is kept before it leaves', async () => {
  drafts.set('ws-1/ch-2', 'half a thought')
  kept = [
    {
      ...conversation,
      submission: { artifactIds: ['file-1'], bodyText: 'old', idempotencyKey: 'old', mentions: [] },
      machineId: null,
      queuedAt: 0,
    },
  ]
  wrote.length = 0
  const dispose = createRoot((stop) => {
    useUnsentMessages(conversation, () => true)
    return stop
  })
  flush()
  await settle()
  await settle()
  expect(workspaceStore.snapshot().drafts['ch-2']).toBe('old\n\nhalf a thought')
  expect(attachmentsOf(workspaceStore.snapshot(), 'ch-2')).toEqual(['file-1'])
  expect(wrote).toEqual(['draft ws-1/ch-2', 'dequeue old'])
  expect(drafts.get('ws-1/ch-2')).toBe('old\n\nhalf a thought')
  dispose()
  drafts.clear()
  reload()
})

test('a first message whose page closed before it was sent goes out on the next visit, once', async () => {
  await queueUnsent('ws-1', 'ch-2', typed('first words'))
  let opening: string | undefined = 'first words'
  const visit = () => {
    let unsent!: ReturnType<typeof useUnsentMessages>
    const dispose = createRoot((stop) => {
      unsent = useUnsentMessages(
        conversation,
        () => opening === undefined,
        () => true,
        () => opening
      )
      return stop
    })
    flush()
    return { unsent, dispose }
  }
  const page = visit()
  await settle()
  // The page sends it itself, so it is not among the waiting ones.
  expect(page.unsent.waiting()).toEqual([])
  page.dispose()
  opening = undefined
  publishMachineSelection('ws-1', {
    machines: [],
    choice: { machine: { deviceId: 'mac' } },
  } as never)
  const next = visit()
  await settle()
  expect(next.unsent.submission()?.submission.idempotencyKey).toBe('first words')
  next.unsent.settled()
  await settle()
  expect(kept).toEqual([])
  next.dispose()
})

test('a kept draft comes back with its files and the key it was sent with', async () => {
  const first = openComposer()
  flush()
  await settle()
  workspaceStore.getState().setDraft('ch-2', 'see this')
  keepAttachments('ch-2', ['file-2'])
  keptSubmissionKeys.set('ch-2', { signature: 'see this', key: 'key-1' })
  flush()
  first()
  await settle()
  workspaceStore.replaceConventionalState({ drafts: {}, draftAttachments: {} })
  flush()
  const second = openComposer()
  flush()
  await settle()
  expect(workspaceStore.snapshot().drafts['ch-2']).toBe('see this')
  expect(attachmentsOf(workspaceStore.snapshot(), 'ch-2')).toEqual(['file-2'])
  expect(keptSubmissionKeys.get('ch-2')?.key).toBe('key-1')
  second()
})

test('what is written for another machine is there after the page was closed, until it is sent', async () => {
  drafts.set('remote/prompt:ws-1:mac', 'fix the build')
  const back = remoteField('prompt:ws-1:mac')
  await settle()
  expect(back.draft[0]()).toBe('fix the build')
  back.draft[1]('fix the build and test it')
  back.dispose()
  await settle()
  expect(drafts.get('remote/prompt:ws-1:mac')).toBe('fix the build and test it')
  const again = remoteField('prompt:ws-1:mac')
  again.draft[2]('fix the build and test it')
  await settle()
  expect(drafts.has('remote/prompt:ws-1:mac')).toBe(false)
  again.dispose()
})

test('a Pi Roam chat has its words, and the id of a message that may have arrived, after a reload', async () => {
  for (const [session, text] of [
    ['s1:', 'roam:s1:1'],
    ['ws-1:mac', 'roam-new:ws-1:mac'],
  ] as const) {
    const first = openChat(session)
    await settle()
    expect(first.ready()).toBe(true)
    const { setDraft } = workspaceStore.getState()
    setDraft(text, 'plan it')
    setDraft('roam:other:1', 'elsewhere')
    setDraft(`roam-beside:${text}`, '{"last":{"words":"plan it","id":"id-1"}}')
    flush()
    // The page is killed as the message goes: nothing more is written.
    const atKill = new Map(drafts)
    first.dispose()
    drafts.clear()
    for (const [key, value] of atKill) drafts.set(key, value)
    workspaceStore.replaceConventionalState({ drafts: {} })
    flush()
    const second = openChat(session)
    await settle()
    expect(workspaceStore.snapshot().drafts).toEqual({
      [text]: 'plan it',
      [`roam-beside:${text}`]: '{"last":{"words":"plan it","id":"id-1"}}',
    })
    workspaceStore.getState().setDraft(text, '')
    workspaceStore.getState().setDraft(`roam-beside:${text}`, '')
    flush()
    await settle()
    expect(drafts.has(`ws-1/mac/${session}`)).toBe(false)
    second.dispose()
  }
})
