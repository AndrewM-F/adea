// Long transcripts are projected from the loaded messages in one pass, and a refetched copy of the
// open channel must not merge an unchanged page back into itself and reproject every row.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { messageQueryKeys } = await import('@adea-ai/data')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  for (const key of Object.keys(reads)) delete reads[key]
})
afterAll(() => GlobalRegistrator.unregister())

const noop = () => undefined
const settled = async () => undefined
const at = '2026-12-01T08:00:00.000Z'
let workspaceId = 'w-projection'
let workspaces = 0
const nextWorkspace = () => (workspaceId = `w-projection-${(workspaces += 1)}`)

const channel = (id: string, version = 1) =>
  ({
    createdAt: at,
    id,
    kind: 'project',
    lifecycleState: 'active',
    participants: [],
    title: `Channel ${id}`,
    updatedAt: at,
    version,
    visibility: 'workspace',
    workspaceId,
  }) as unknown as ChannelSummary

const reads: Record<string, number> = {}
const read = (field: string) => {
  reads[field] = (reads[field] ?? 0) + 1
}
const resetReads = () => {
  for (const key of Object.keys(reads)) delete reads[key]
}
const readCount = (field: string) => reads[field] ?? 0
const totalReads = () => Object.values(reads).reduce((sum, count) => sum + count, 0)

type Fields = Readonly<{
  artifactIds: readonly string[]
  bodyText: string
  channelId: string
  createdAt: string
  deleted: boolean
  id: string
  mentions: readonly { kind: 'agent'; agentId: string }[]
  sender: OpenedMessage['sender']
  sequence: number
  updatedAt: string
  version: number
  workspaceId: string
}> &
  Partial<
    Pick<
      OpenedMessage,
      | 'bodyStatus'
      | 'deletedAt'
      | 'hasGroupAddressRequest'
      | 'replyToMessageId'
      | 'taskId'
      | 'threadRootMessageId'
    >
  >

const plainFields = (channelId: string, sequence: number, extra: Partial<Fields> = {}): Fields => {
  const day = Math.floor((sequence - 1) / 40)
  const createdAt = new Date(Date.UTC(2026, 11, 1, 8, day * 1440 + (sequence % 40))).toISOString()
  const isUser = sequence % 2 === 1
  return {
    artifactIds:
      sequence % 9 === 0 ? [`artifact-${sequence % 40}`, `artifact-${(sequence + 7) % 40}`] : [],
    bodyText: `Message ${sequence}`,
    channelId,
    createdAt,
    deleted: false,
    id: `${channelId}-m${sequence}`,
    mentions: [],
    sender: isUser
      ? { kind: 'user', userId: 'me' }
      : sequence % 17 === 0
        ? { kind: 'system', systemId: 'octy.brief' }
        : { kind: 'agent', agentId: 'agent-1' },
    sequence,
    threadRootMessageId: undefined,
    updatedAt: createdAt,
    version: 1,
    workspaceId,
    ...extra,
  }
}

/** A message whose fields count reads, so the projection's operand count is deterministic. */
function countedMessage(fields: Fields): OpenedMessage {
  const target: Record<string, unknown> = {}
  for (const key of Object.keys(fields)) {
    let value = (fields as Record<string, unknown>)[key]
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get() {
        read(key)
        return value
      },
      set(next) {
        value = next
      },
    })
  }
  return target as unknown as OpenedMessage
}

// A page snapshot ends Solid's store walk at the page object, as the data query's pages do.
const pageSnapshot = <T extends object>(value: T): T =>
  Object.assign(Object.create({ [Symbol.toStringTag]: 'QuerySnapshot' }), value)

const pageKeyFor = (channelId: string) =>
  messageQueryKeys.page(workspaceId, channelId, { limit: 100, tail: true })

function mount(client: object, first: ChannelSummary) {
  const [open, setOpen] = createSignal(first)
  const [draft, setDraft] = createSignal('')
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, structuralSharing: false } },
  })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={open()}
          client={client as never}
          currentUserId="me"
          draft={draft()}
          onDraftChange={setDraft}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId={workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return { queryClient, setOpen }
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-message-id]')]
const rowIds = () => rows().map((row) => row.dataset.messageId)
const dividers = () =>
  [...document.querySelectorAll<HTMLElement>('[role="separator"]')].map((el) => el.textContent)
const transcriptText = () =>
  document.querySelector('[data-conventional-transcript]')?.textContent ?? ''

test('a refetched channel copy skips reprojection, while a real update still applies in one pass', async () => {
  nextWorkspace()
  const first = channel('c1')
  const count = 2_000
  const stored: OpenedMessage[] = Array.from({ length: count }, (_, index) =>
    countedMessage(plainFields(first.id, index + 1))
  )
  const client = {
    listMessages: async () => ({ messages: stored }),
    listArtifactsPage: async () => ({ artifacts: [] }),
    listArtifactsByIds: async () => [],
  }
  const { queryClient, setOpen } = mount(client, first)
  await until(() => rowIds().length > 0 && rowIds().at(-1) === 'c1-m2000', 'the long transcript')
  await promisesSettled()

  const beforeRows = rows()
  const beforeIds = rowIds()
  const beforeText = transcriptText()
  const beforeDividers = dividers()
  resetReads()

  // The channel list refetches after a message and hands over a new copy of the open conversation.
  setOpen(channel('c1', 2))
  setOpen(channel('c1', 3))
  flush()
  await promisesSettled()

  expect(rowIds()).toEqual(beforeIds)
  expect(rows().every((row, index) => row === beforeRows[index])).toBe(true)
  expect(transcriptText()).toBe(beforeText)
  expect(dividers()).toEqual(beforeDividers)
  expect(readCount('artifactIds')).toBe(0)
  expect(readCount('sequence')).toBe(0)
  expect(readCount('sender')).toBe(0)
  expect(readCount('threadRootMessageId')).toBe(0)
  expect(totalReads()).toBeLessThanOrEqual(2)

  // A real status update of a hidden message still reprojects the loaded history, with each
  // message's artifact list read once rather than once per flattening pass.
  resetReads()
  const hidden = 100
  const pageKey = pageKeyFor(first.id)
  stored[hidden] = countedMessage({
    ...plainFields(first.id, hidden + 1, { bodyText: 'Updated hidden message', version: 2 }),
  })
  queryClient.setQueryData(
    pageKey,
    pageSnapshot({
      messages: [...stored],
      conversationAudienceEpoch: 0,
      nextBeforeSequence: undefined,
    })
  )
  flush()
  await promisesSettled()

  expect(rowIds()).toEqual(beforeIds)
  expect(rows().every((row, index) => row === beforeRows[index])).toBe(true)
  expect(readCount('artifactIds')).toBe(count)
  expect(readCount('artifactIds')).toBeLessThanOrEqual(count)
  expect(readCount('threadRootMessageId')).toBe(count)
  expect(readCount('sequence')).toBeLessThanOrEqual(3 * count + 100)

  // A visible message update still reaches its row in place, keeping the same DOM row.
  const last = stored[count - 1]!
  const lastRow = rows().at(-1)!
  stored[count - 1] = countedMessage({
    ...plainFields(first.id, last.sequence, {
      bodyText: 'Visible message updated',
      updatedAt: '2026-12-31T09:00:00.000Z',
      version: 2,
    }),
  })
  queryClient.setQueryData(
    pageKey,
    pageSnapshot({
      messages: [...stored],
      conversationAudienceEpoch: 0,
      nextBeforeSequence: undefined,
    })
  )
  flush()
  await until(
    () => rows().at(-1)?.textContent?.includes('Visible message updated') === true,
    'the updated visible row'
  )
  expect(rows().length).toBe(beforeRows.length)
  expect(rows().at(-1)).toBe(lastRow)
  expect(
    rows()
      .slice(0, -1)
      .every((row, index) => row === beforeRows[index])
  ).toBe(true)
})

test('one-pass projection keeps root order, day dividers, hidden suggestions and thread replies out', async () => {
  nextWorkspace()
  const first = channel('c1')
  const day1 = '2026-12-01T08:00:00.000Z'
  const day2 = '2026-12-02T08:00:00.000Z'
  const fields = (sequence: number, extra: Partial<Fields>): Fields =>
    plainFields(first.id, sequence, { createdAt: day1, updatedAt: day1, ...extra })
  const stored: OpenedMessage[] = [
    countedMessage(fields(1, { bodyText: 'First question' })),
    countedMessage(
      fields(2, { bodyText: 'First answer', sender: { kind: 'agent', agentId: 'a' } })
    ),
    countedMessage(
      fields(3, {
        bodyText: 'Thread reply',
        threadRootMessageId: `${first.id}-m1`,
        artifactIds: ['thread-artifact'],
      })
    ),
    countedMessage(
      fields(4, {
        bodyText: 'Hidden suggestion',
        deleted: true,
        sender: { kind: 'system', systemId: 'octy.suggestion' },
      })
    ),
    countedMessage(
      fields(5, {
        bodyText: 'Second day question',
        createdAt: day2,
        updatedAt: day2,
        artifactIds: ['root-artifact'],
      })
    ),
  ]
  const backfill: string[][] = []
  const client = {
    listMessages: async () => ({ messages: stored }),
    listArtifactsPage: async () => ({ artifacts: [] }),
    listArtifactsByIds: async (_workspaceId: string, ids: string[]) => {
      backfill.push([...ids])
      return []
    },
  }
  mount(client, first)
  await until(
    () => rowIds().join(',') === `${first.id}-m1,${first.id}-m2,${first.id}-m5`,
    'the projected rows'
  )
  await promisesSettled()
  expect(rowIds()).toEqual([`${first.id}-m1`, `${first.id}-m2`, `${first.id}-m5`])
  expect(transcriptText()).toContain('First question')
  expect(transcriptText()).toContain('First answer')
  expect(transcriptText()).toContain('Second day question')
  expect(transcriptText()).not.toContain('Thread reply')
  expect(transcriptText()).not.toContain('Hidden suggestion')
  // The second day starts a divider even though the previous root is a day earlier.
  expect(dividers().some((label) => label?.includes('December 2, 2026'))).toBe(true)
  // Root artifact ids precede the thread reply's id, as the loaded history names them.
  await until(() => backfill.length > 0, 'the artifact backfill')
  const ids = backfill.flat()
  expect(ids).toContain('root-artifact')
  expect(ids).toContain('thread-artifact')
  expect(ids.indexOf('root-artifact')).toBeLessThan(ids.indexOf('thread-artifact'))
})
