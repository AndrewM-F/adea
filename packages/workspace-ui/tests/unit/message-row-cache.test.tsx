// Row projections: unchanged refreshes keep the time, attachment, label and private-resolution
// work they already did, while a changed field, artifact status, sender or body still reaches the
// row in place without remounting it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary, OpenedMessage } from '@adea-ai/types'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageRow } = await import('../../src/message-row')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  window.localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const CURRENT_USER = 'user-1'
const agents = new Map<string, AgentSummary>([
  ['agent-1', { id: 'agent-1', name: 'Research Agent' } as AgentSummary],
])

function message(overrides: Partial<OpenedMessage> = {}): OpenedMessage {
  return {
    id: 'message-1',
    workspaceId: 'workspace-1',
    channelId: 'channel-1',
    bodyText: 'Hello there',
    artifactIds: [],
    mentions: [],
    deleted: false,
    sender: { kind: 'user', userId: CURRENT_USER },
    sequence: 1,
    version: 1,
    createdAt: '2031-07-08T14:22:00Z',
    updatedAt: '2031-07-08T14:22:00Z',
    ...overrides,
  }
}

function countedArtifact(
  values: {
    id: string
    availability: ArtifactSummary['availability']
    deletionState: ArtifactSummary['deletionState']
    filename: string
    mediaType: string
    sizeBytes: number
  },
  reads: { count: number }
): ArtifactSummary {
  const artifact = { id: values.id } as ArtifactSummary
  for (const field of [
    'availability',
    'deletionState',
    'filename',
    'mediaType',
    'sizeBytes',
  ] as const)
    Object.defineProperty(artifact, field, {
      enumerable: true,
      get() {
        reads.count += 1
        return values[field]
      },
    })
  return artifact
}

function countTimeFormats() {
  const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!
  const original = descriptor.get!
  const counts = { value: 0 }
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    configurable: true,
    enumerable: false,
    get() {
      const bound = original.call(this)
      return (date: Date | number) => {
        counts.value += 1
        return bound(date)
      }
    },
  })
  return {
    counts,
    restore() {
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', descriptor)
    },
  }
}

const displayed = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso))

test('an unchanged timestamp formats once and a changed one reformats', () => {
  const createdAt = '2031-08-09T15:07:00Z'
  const later = '2031-08-09T16:41:00Z'
  const expected = displayed(createdAt)
  const laterExpected = displayed(later)
  const formats = countTimeFormats()
  try {
    const [first, setFirst] = createSignal(
      message({ id: 'message-a', bodyText: 'First', createdAt, updatedAt: createdAt })
    )
    const [second] = createSignal(
      message({ id: 'message-b', bodyText: 'Second', createdAt, updatedAt: createdAt })
    )
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <>
          <MessageRow agents={agents} artifacts={new Map()} message={first()} />
          <MessageRow agents={agents} artifacts={new Map()} message={second()} />
        </>
      ),
      root
    )
    const times = () => [...root.querySelectorAll('time')]
    expect(times().map((node) => node.textContent)).toEqual([expected, expected])
    expect(formats.counts.value).toBe(1)
    const firstTime = times()[0]

    setFirst(
      message({
        id: 'message-a',
        bodyText: 'First, edited',
        createdAt,
        updatedAt: createdAt,
        editedAt: createdAt,
      })
    )
    flush()
    expect(root.textContent).toContain('First, edited')
    expect(formats.counts.value).toBe(1)
    expect(times()[0]).toBe(firstTime)

    setFirst(
      message({ id: 'message-a', bodyText: 'First, edited', createdAt: later, updatedAt: later })
    )
    flush()
    expect(times()[0]?.getAttribute('datetime')).toBe(later)
    expect(times()[0]?.textContent).toBe(laterExpected)
    expect(formats.counts.value).toBe(2)
  } finally {
    formats.restore()
  }
})

test('attachment projections reuse an unchanged record and update when its status or value changes', () => {
  const reads = { count: 0 }
  const first = countedArtifact(
    {
      id: 'artifact-cache-1',
      availability: 'available',
      deletionState: 'active',
      filename: 'report.md',
      mediaType: 'text/markdown',
      sizeBytes: 2048,
    },
    reads
  )
  const [artifacts, setArtifacts] = createSignal<ReadonlyMap<string, ArtifactSummary>>(
    new Map([[first.id, first]])
  )
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageRow
        agents={agents}
        artifacts={artifacts()}
        message={message({ artifactIds: ['artifact-cache-1'] })}
      />
    ),
    root
  )
  const attachment = () => root.querySelector('[data-slot="attachment"]')!
  expect(attachment().getAttribute('data-status')).toBe('ready')
  expect(attachment().textContent).toContain('report.md')
  expect(reads.count).toBe(5)

  // A new map holding the same immutable record needs no reprojection and no new node.
  const node = attachment()
  reads.count = 0
  setArtifacts(new Map([[first.id, first]]))
  flush()
  expect(reads.count).toBe(0)
  expect(attachment()).toBe(node)
  expect(attachment().getAttribute('data-status')).toBe('ready')

  // A fresh record with identical fields projects again but keeps the same attachment node.
  const equivalent = countedArtifact(
    {
      id: first.id,
      availability: 'available',
      deletionState: 'active',
      filename: 'report.md',
      mediaType: 'text/markdown',
      sizeBytes: 2048,
    },
    reads
  )
  setArtifacts(new Map([[first.id, equivalent]]))
  flush()
  expect(reads.count).toBe(5)
  expect(attachment()).toBe(node)

  // A changed availability reaches the same card.
  reads.count = 0
  const failed = countedArtifact(
    {
      id: first.id,
      availability: 'failed',
      deletionState: 'active',
      filename: 'report.md',
      mediaType: 'text/markdown',
      sizeBytes: 2048,
    },
    reads
  )
  setArtifacts(new Map([[first.id, failed]]))
  flush()
  expect(reads.count).toBe(5)
  expect(attachment().getAttribute('data-status')).toBe('unavailable')
  expect(attachment().textContent).toContain('Failed')
  expect(root.textContent).toContain('report.md')

  // Removing the record falls back to the unavailable card, and restoring it returns to ready.
  reads.count = 0
  setArtifacts(new Map())
  flush()
  expect(attachment().textContent).toContain('Unavailable Artifact')
  setArtifacts(new Map([[first.id, first]]))
  flush()
  expect(attachment().getAttribute('data-status')).toBe('ready')
  expect(reads.count).toBe(0)
})

test('a refreshed message keeps focus, actions and nodes until the sender changes', () => {
  const base = message({
    id: 'message-keep',
    sender: { kind: 'agent', agentId: 'agent-1' },
    bodyText: 'Checked the workspace.',
    editedAt: '2031-07-08T14:30:00Z',
  })
  const statusMessage = message({ id: 'message-status', bodyText: 'Sending this' })
  const seen: string[] = []
  const [shown, setShown] = createSignal(base)
  const [pending, setPending] = createSignal(false)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <>
        <MessageRow
          agents={agents}
          artifacts={new Map()}
          currentUserId={CURRENT_USER}
          message={shown()}
          onDelete={() => seen.push('delete')}
          onEdit={() => seen.push('edit')}
          onOpenThread={(id) => seen.push(`thread:${id}`)}
        />
        <MessageRow
          agents={agents}
          artifacts={new Map()}
          currentUserId={CURRENT_USER}
          message={statusMessage}
          pending={pending()}
        />
      </>
    ),
    root
  )
  const row = root.querySelector('[data-message-id="message-keep"]')!.parentElement!
  const statusRow = root.querySelector('[data-message-id="message-status"]')!.parentElement!
  const thread = root.querySelector<HTMLButtonElement>(
    '[data-message-id="message-keep"] button[aria-label="Thread"]'
  )!
  thread.focus()
  const article = root.querySelector('[data-message-id="message-keep"]')!
  const time = article.querySelector('time')!
  const statusArticle = root.querySelector('[data-message-id="message-status"]')!
  const statusTime = statusArticle.querySelector('time')!
  expect(document.activeElement).toBe(thread)

  // Fresh objects and arrays with unchanged fields keep the row's DOM, time and focus.
  setShown({
    ...base,
    sender: { ...base.sender },
    artifactIds: [...base.artifactIds],
    mentions: [...base.mentions],
    version: 2,
    updatedAt: '2031-07-08T14:31:00Z',
  })
  flush()
  expect(document.activeElement).toBe(thread)
  expect(row.querySelector('article')).toBe(article)
  expect(article.querySelector('time')).toBe(time)
  expect(article.getAttribute('aria-label')).toBe('Research Agent')
  expect(row.textContent).toContain('Checked the workspace.')
  expect(row.textContent).toContain('edited')
  thread.click()
  root.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')!.click()
  root.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!.click()
  expect(seen).toEqual(['thread:message-keep', 'edit', 'delete'])

  // A status update keeps the same row node and swaps only the pending state.
  expect(statusArticle.getAttribute('aria-busy')).toBeNull()
  setPending(true)
  flush()
  expect(statusRow.querySelector('article')).toBe(statusArticle)
  expect(statusArticle.querySelector('time')).toBe(statusTime)
  expect(statusArticle.getAttribute('aria-busy')).toBe('true')
  expect(statusRow.querySelector('[aria-label="Sending"]')).not.toBeNull()
  setPending(false)
  flush()
  expect(statusArticle.getAttribute('aria-busy')).toBeNull()
  expect(statusRow.querySelector('[aria-label="Sending"]')).toBeNull()

  // A changed sender reaches the label, and a changed body reaches the markdown body in place.
  setShown({ ...shown(), sender: { kind: 'agent', agentId: 'agent-2' } })
  flush()
  expect(row.querySelector('article')).toBe(article)
  expect(article.getAttribute('aria-label')).toBe('Agent')
  setShown({ ...shown(), bodyText: 'A new reply.' })
  flush()
  expect(row.querySelector('article')).toBe(article)
  expect(row.textContent).toContain('A new reply.')
})

test('a physical agent map refresh updates the lead label and the reader can change', () => {
  const leadOne = { id: 'lead-1', name: 'Lead One', isWorkspaceLead: true } as AgentSummary
  const leadTwo = { id: 'lead-2', name: 'Lead Two', isWorkspaceLead: true } as AgentSummary
  const [leadMap, setLeadMap] = createSignal<ReadonlyMap<string, AgentSummary>>(
    new Map([[leadOne.id, leadOne]])
  )
  const brief = message({
    id: 'message-brief',
    sender: { kind: 'system', systemId: 'octy.brief' },
    bodyText: '**Brief**\n\n- One item',
  })
  const reader = createSignal<string | undefined>(CURRENT_USER)
  const [currentUserId, setCurrentUserId] = reader
  const userMessage = message({ id: 'message-person', sender: { kind: 'user', userId: 'user-2' } })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <>
        <MessageRow agents={leadMap()} artifacts={new Map()} message={brief} />
        <MessageRow
          agents={leadMap()}
          artifacts={new Map()}
          currentUserId={currentUserId()}
          message={userMessage}
          personLabel="Dana"
        />
      </>
    ),
    root
  )
  expect(root.querySelector('[data-message-id="message-brief"]')?.getAttribute('aria-label')).toBe(
    'Lead One'
  )
  expect(root.querySelector('[data-message-id="message-person"]')?.getAttribute('aria-label')).toBe(
    'Dana'
  )
  setLeadMap(new Map([[leadTwo.id, leadTwo]]))
  flush()
  expect(root.querySelector('[data-message-id="message-brief"]')?.getAttribute('aria-label')).toBe(
    'Lead Two'
  )
  expect(root.querySelector('[data-message-id="message-brief"]')?.textContent).toContain('Lead Two')
  setCurrentUserId('user-2')
  flush()
  expect(root.querySelector('[data-message-id="message-person"]')?.getAttribute('aria-label')).toBe(
    'You'
  )
})

test('a refreshed private message while loading does not read again and still opens once', async () => {
  let reads = 0
  let resolve!: (value: { plaintext: string }) => void
  const privateContent = {
    read: () => {
      reads += 1
      return new Promise<{ plaintext: string }>((next) => (resolve = next))
    },
  }
  const base = message({
    id: 'message-private',
    bodyText: undefined,
    bodyContentRefId: 'content-cache-refresh',
  })
  const [shown, setShown] = createSignal(base)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageRow
        agents={agents}
        artifacts={new Map()}
        message={shown()}
        privateContent={privateContent}
      />
    ),
    root
  )
  expect(reads).toBe(1)
  expect(root.querySelector('[aria-label="Opening private content"]')).not.toBeNull()
  setShown({ ...base, version: 2, updatedAt: '2031-07-08T14:23:00Z' })
  flush()
  expect(reads).toBe(1)
  expect(root.querySelector('[aria-label="Opening private content"]')).not.toBeNull()
  resolve({ plaintext: 'Opened once' })
  await new Promise((next) => setTimeout(next, 0))
  flush()
  expect(reads).toBe(1)
  expect(root.textContent).toContain('Opened once')
  expect(root.querySelector('[aria-label="Opening private content"]')).toBeNull()
})
