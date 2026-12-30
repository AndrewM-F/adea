import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary, MessageSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageRow } = await import('../../src/message-row')
const { followDeviceTimeZone } = await import('@adea-ai/state/device-time-zone')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
// A turn's actions are icons named by aria-label; a status action (Retry) is a word.
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label
  )

function message(overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id: 'message-1',
    workspaceId: 'workspace-1',
    channelId: 'channel-1',
    bodyText: 'Hello there',
    artifactIds: [],
    mentions: [],
    deleted: false,
    sender: { kind: 'user', userId: 'user-1' },
    sequence: 1,
    version: 1,
    createdAt: '2026-01-01T09:30:00Z',
    updatedAt: '2026-01-01T09:30:00Z',
    ...overrides,
  }
}

const agents = new Map([['agent-1', { id: 'agent-1', name: 'Research Agent' } as AgentSummary]])

function artifact(overrides: Partial<ArtifactSummary> = {}): ArtifactSummary {
  return {
    id: 'artifact-1',
    availability: 'available',
    deletionState: 'active',
    filename: 'launch-brief.md',
    mediaType: 'text/markdown',
    sizeBytes: 2048,
    ...overrides,
  } as ArtifactSummary
}

function mount(props: Partial<Parameters<typeof MessageRow>[0]> & { message: MessageSummary }) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <MessageRow agents={agents} artifacts={new Map()} {...props} />, root)
  return root
}

test("the user's own message is a bubble in a user turn", () => {
  const root = mount({ message: message({ bodyText: 'Ship it' }) })
  const article = root.querySelector('article')!
  expect(article.dataset.slot).toBe('message')
  expect(article.dataset.role).toBe('user')
  expect(article.getAttribute('aria-label')).toBe('You')
  expect(article.dataset.messageId).toBe('message-1')
  expect(article.querySelector('[data-slot="bubble"]')?.textContent).toBe('Ship it')
  expect(article.querySelector('time')?.getAttribute('datetime')).toBe('2026-01-01T09:30:00Z')
})

test("another person's message carries their name, and an answer the question it belongs to", () => {
  const reader = { currentUserId: 'user-1' }
  const other = mount({
    ...reader,
    message: message({ sender: { kind: 'user', userId: 'user-2' } }),
    personLabel: 'Dana',
  })
  expect(other.querySelector('article')!.getAttribute('aria-label')).toBe('Dana')
  expect(other.querySelector('[data-answering]')).toBeNull()
  dispose?.()
  const answer = mount({
    ...reader,
    answering: 'Answering Dana: who writes the changelog?',
    message: message({ sender: { kind: 'agent', agentId: 'agent-1' } }),
  })
  expect(answer.querySelector('[data-answering]')?.textContent).toBe(
    'Answering Dana: who writes the changelog?'
  )
})

test("the time ends the row under the user's own message, after the hidden actions", () => {
  const root = mount({ message: message({ editedAt: '2026-01-01T09:40:00Z' }) })
  const footer = root.querySelector('[data-slot="message-footer"]')!
  expect(footer.lastElementChild?.tagName).toBe('TIME')
  expect(footer.firstElementChild?.getAttribute('data-slot')).toBe('message-actions')
  expect(footer.querySelectorAll('time')).toHaveLength(1)
})

test("an Agent's and the system's messages are articles without a bubble", () => {
  const root = mount({
    message: message({ sender: { kind: 'agent', agentId: 'agent-1' }, bodyText: 'Done' }),
  })
  const article = root.querySelector('article')!
  expect(article.dataset.role).toBe('assistant')
  expect(article.getAttribute('aria-label')).toBe('Research Agent')
  expect(article.querySelector('[data-slot="message-header"]')?.textContent).toContain(
    'Research Agent'
  )
  expect(article.querySelector('[data-slot="bubble"]')).toBeNull()
  expect(article.querySelector('[data-slot="message-content"]')?.textContent).toContain('Done')

  dispose?.()
  document.body.innerHTML = ''
  const system = mount({ message: message({ sender: { kind: 'system', systemId: 'adea' } }) })
  expect(system.querySelector('article')?.dataset.role).toBe('system')
  expect(system.querySelector('article')?.getAttribute('aria-label')).toBe('ADEA')
})

test('fenced code renders as the shared CodeBlock and copies its source exactly', async () => {
  const code = 'const a = 1\n\n  return a'
  const copied: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value: string) => void copied.push(value) },
  })
  const root = mount({
    message: message({
      sender: { kind: 'agent', agentId: 'agent-1' },
      bodyText: `Here:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nThat is all.`,
    }),
  })
  const block = root.querySelector('[data-slot="code-block"]')
  expect(block).not.toBeNull()
  expect(root.textContent).toContain('That is all.')
  ;[...block!.querySelectorAll('button')]
    .find((candidate) => candidate.getAttribute('aria-label')?.startsWith('Copy'))!
    .click()
  await settle()
  expect(copied).toEqual([code])
})

test("an Agent's stat that only says checking... reads as not checked", async () => {
  // Octy's "what can you do?" reply drew "Machines connected: checking..." as a still figure that
  // never moved on (Dec 20 omarchy run).
  const root = mount({
    message: message({
      sender: { kind: 'agent', agentId: 'agent-1' },
      bodyText:
        'I can help.\n\n```stats\n[{"label":"Machines connected","value":"checking..."}]\n```',
    }),
  })
  await settle()
  expect(root.textContent).toContain('Machines connected')
  expect(root.textContent).toContain('Not checked')
  expect(root.textContent).not.toContain('checking...')
})

test("a person's own message keeps a stats fence exactly as typed", async () => {
  const body = '```stats\n[{"label":"Machines connected","value":"checking..."}]\n```'
  const root = mount({ message: message({ bodyText: body }) })
  await settle()
  expect(root.textContent).toContain('checking...')
})

test('a deleted message replaces its body and drops its actions', () => {
  const root = mount({
    message: message({ deleted: true, bodyText: 'secret plan' }),
    onDelete: () => {},
    onEdit: () => {},
    onOpenThread: () => {},
  })
  expect(root.textContent).toContain('Message deleted')
  expect(root.textContent).not.toContain('secret plan')
  expect(button('Thread')).toBeUndefined()
  expect(button('Edit')).toBeUndefined()
  expect(button('Delete')).toBeUndefined()
})

test('a pending message is busy and says it is sending', () => {
  const root = mount({ message: message(), pending: true })
  const article = root.querySelector('article')!
  expect(article.getAttribute('aria-busy')).toBe('true')
  expect(article.querySelector('[data-slot="bubble"]')?.getAttribute('data-state')).toBe('pending')
  expect(
    article
      .querySelector('[data-slot="bubble-status"] [data-slot="spinner"]')
      ?.getAttribute('aria-label')
  ).toBe('Sending')
})

test('a failed message offers Retry', () => {
  let retried = 0
  const root = mount({ message: message(), retry: () => retried++ })
  expect(root.querySelector('[data-slot="bubble"]')?.getAttribute('data-state')).toBe('failed')
  expect(root.querySelector('[data-slot="bubble-status"]')?.getAttribute('role')).toBe('alert')
  button('Retry')!.click()
  expect(retried).toBe(1)

  dispose?.()
  document.body.innerHTML = ''
  let agentRetried = 0
  mount({
    message: message({ sender: { kind: 'agent', agentId: 'agent-1' } }),
    retry: () => agentRetried++,
  })
  button('Retry')!.click()
  expect(agentRetried).toBe(1)
})

test('row actions open the thread, edit and delete, and a thread reply has no Thread action', () => {
  const calls: string[] = []
  mount({
    message: message({ editedAt: '2026-01-01T09:31:00Z' }),
    onDelete: () => calls.push('delete'),
    onEdit: () => calls.push('edit'),
    onOpenThread: (id) => calls.push(`thread:${id}`),
    onThreadIntent: (id) => calls.push(`intent:${id}`),
  })
  expect(document.body.textContent).toContain('edited')
  // Hover is the intent signal; the tooltip focus gate only passes focus that follows a Tab.
  button('Thread')!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
  button('Thread')!.click()
  button('Edit')!.click()
  button('Delete')!.click()
  expect(calls).toEqual(['intent:message-1', 'thread:message-1', 'edit', 'delete'])

  dispose?.()
  document.body.innerHTML = ''
  mount({ message: message({ threadRootMessageId: 'root' }), onOpenThread: () => {} })
  expect(button('Thread')).toBeUndefined()
})

test('attachments render as shared Attachment cards that state their availability', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageRow
        agents={agents}
        artifacts={
          new Map([
            ['artifact-1', artifact()],
            [
              'artifact-2',
              artifact({ id: 'artifact-2', filename: 'old.md', deletionState: 'deleted' }),
            ],
          ])
        }
        message={message({ artifactIds: ['artifact-1', 'artifact-2', 'artifact-missing'] })}
      />
    ),
    root
  )
  const attachments = [...root.querySelectorAll('[data-slot="attachment"]')]
  expect(attachments.map((element) => element.getAttribute('data-variant'))).toEqual([
    'card',
    'card',
    'card',
  ])
  expect(attachments.map((element) => element.getAttribute('data-status'))).toEqual([
    'ready',
    'unavailable',
    'unavailable',
  ])
  expect(attachments[0]?.textContent).toContain('launch-brief.md')
  expect(attachments[0]?.textContent).toContain('2 KB')
  expect(attachments[1]?.textContent).toContain('Deleted')
  expect(attachments[2]?.textContent).toContain('Unavailable Artifact')
  expect(root.querySelector('[data-slot="attachment"] button')).toBeNull()
})

test('a linked task opens from the row', () => {
  const opened: string[] = []
  mount({
    message: message(),
    onOpenTask: (id) => opened.push(id),
    task: { id: 'task-1', title: 'Launch' } as never,
  })
  button('Task · Launch')!.click()
  expect(opened).toEqual(['task-1'])
})

test('a body without plain text is passed to the private content reader', async () => {
  let reads = 0
  const root = mount({
    message: message({ bodyText: undefined, bodyContentRefId: 'content-1' }),
    privateContent: {
      read: async () => {
        reads++
        return { plaintext: 'opened privately' }
      },
    },
  })
  await settle()
  expect(reads).toBe(1)
  expect(root.textContent).toContain('opened privately')
})

test('a private body that is still opening is not called unauthorized', async () => {
  let refuse!: (error: Error) => void
  const root = mount({
    message: message({ bodyText: undefined, bodyContentRefId: 'content-opening' }),
    privateContent: {
      read: () =>
        new Promise((_resolve, reject) => {
          refuse = reject
        }),
    },
  })
  await settle()
  expect(root.querySelector('[aria-label="Opening private content"]')).not.toBeNull()
  expect(root.textContent).not.toContain('not currently authorized')
  refuse(new Error('refused'))
  await settle()
  expect(root.textContent).toContain('Private content unavailable')
  expect(root.textContent).toContain('This device is not currently authorized for this content.')
})

const sealedBody = { workspaceId: 'w', messageId: 'message-1', field: 'body', ckv: 1 } as never

test('a sealed message this device cannot open says so instead of drawing an empty bubble', async () => {
  jest.useFakeTimers()
  try {
    const root = mount({ message: message({ bodyText: undefined, bodySealed: sealedBody }) })
    // Its key can still arrive: the machine has not answered yet.
    expect(root.querySelector('[aria-label="Opening private content"]')).not.toBeNull()
    expect(root.textContent).not.toContain('Can’t be read')
    jest.advanceTimersByTime(10_000)
    flush()
    expect(root.querySelector('[data-slot="bubble"]')?.textContent).toBe(
      'Can’t be read on this device'
    )
  } finally {
    jest.useRealTimers()
  }
})

test('a sealed message shows its text once the body opens', async () => {
  const [shown, setShown] = createSignal(message({ bodyText: undefined, bodySealed: sealedBody }))
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <MessageRow agents={agents} artifacts={new Map()} message={shown()} />,
    root
  )
  setShown(message({ bodyText: 'Opened', bodySealed: sealedBody }))
  flush()
  expect(root.textContent).toContain('Opened')
  expect(root.querySelector('[role="status"]')).toBeNull()
})

test('a reply with no text says so and offers nothing to copy', () => {
  for (const bodyText of ['', ' \n ']) {
    const root = mount({
      message: message({ bodyText, sender: { kind: 'agent', agentId: 'agent-1' } }),
    })
    expect(root.querySelector('[data-slot="message-content"]')?.textContent).toBe('Empty message')
    expect(root.querySelector('button[aria-label^="Copy"]')).toBeNull()
    dispose?.()
    document.body.innerHTML = ''
  }
})

test('a remounted private row shows its opened body at once without reading again', async () => {
  let reads = 0
  const privateContent = {
    read: async () => {
      reads++
      return { plaintext: 'opened once' }
    },
  }
  const privateMessage = message({ bodyText: undefined, bodyContentRefId: 'content-remount' })
  mount({ message: privateMessage, privateContent })
  await settle()
  dispose?.()
  document.body.innerHTML = ''
  const root = mount({ message: { ...privateMessage }, privateContent })
  expect(root.textContent).toContain('opened once')
  await settle()
  expect(reads).toBe(1)
})

test('a rebuilt row reserves the size it last had and reports its own', () => {
  const observed: string[] = []
  const stopped: string[] = []
  const rowSizes = {
    size: (id: string) => (id === 'message-1' ? 123.5 : undefined),
    observe: (_element: Element, id: string) => {
      observed.push(id)
      return () => void stopped.push(id)
    },
    snapshot: () => new Map(),
    adopt: () => {},
    dispose: () => {},
  }
  const root = mount({ message: message(), rowSizes })
  const article = root.querySelector('article')!
  const row = article.parentElement!
  expect(row.style.getPropertyValue('--message-row-block-size')).toBe('123.5px')
  expect(row.classList.contains('conventional-message-row--reserved')).toBe(true)
  expect(observed).toEqual(['message-1'])

  dispose?.()
  dispose = undefined
  expect(stopped).toEqual(['message-1'])

  document.body.innerHTML = ''
  const unmeasured = mount({ message: message({ id: 'message-2' }), rowSizes })
  const unmeasuredRow = unmeasured.querySelector('article')!.parentElement!
  expect(unmeasuredRow.style.getPropertyValue('--message-row-block-size')).toBe('')
  expect(unmeasuredRow.hasAttribute('class')).toBe(false)
})

test("an Agent's row builds its avatar and time once", () => {
  // The shared header and avatar read these JSX props twice; each read used to
  // build a second, detached copy that the row kept alive for its whole life.
  // Every element built is kept and keyed once the row is drawn: Solid 2 sets a spread's
  // attributes (the avatar's `data-slot`) after the template copy is made.
  const copies: Element[] = []
  const clone = Node.prototype.cloneNode
  Node.prototype.cloneNode = function (this: Node, deep?: boolean) {
    const node = clone.call(this, deep)
    if (node instanceof Element) copies.push(node)
    return node
  } as typeof clone
  try {
    mount({
      message: message({ sender: { kind: 'agent', agentId: 'agent-1' }, bodyText: 'Done' }),
    })
  } finally {
    Node.prototype.cloneNode = clone
  }
  const built: Record<string, number> = {}
  for (const node of copies) {
    const key = node.getAttribute('data-slot') ?? node.tagName.toLowerCase()
    built[key] = (built[key] ?? 0) + 1
  }
  expect(built['conversation-avatar']).toBe(1)
  expect(built.time).toBe(1)
  // The avatar and the thread action each draw one icon.
  expect(built.svg).toBe(2)
  expect(document.querySelectorAll('[data-slot="conversation-avatar"] svg')).toHaveLength(1)
})

test('drawn times, a brief’s too, follow the device to another time zone', async () => {
  const at = '2026-01-01T09:30:00Z'
  const inZone = (timeZone: string) =>
    new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
    }).format(new Date(at))
  const original = Intl.DateTimeFormat.prototype.resolvedOptions
  const stop = followDeviceTimeZone()
  try {
    const mine = mount({ message: message() })
    const brief = document.createElement('div')
    document.body.append(brief)
    const endBrief = render(
      () => (
        <MessageRow
          agents={agents}
          artifacts={new Map()}
          message={message({ sender: { kind: 'system', systemId: 'octy.brief' } })}
        />
      ),
      brief
    )
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
      return { ...original.call(this), timeZone: 'Pacific/Auckland' }
    }
    await settle()
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    flush()
    expect(mine.querySelector('time')?.textContent).toBe(inZone('Pacific/Auckland'))
    expect(brief.textContent).toContain(inZone('Pacific/Auckland'))
    endBrief()
  } finally {
    Intl.DateTimeFormat.prototype.resolvedOptions = original
    stop()
    followDeviceTimeZone()()
  }
})

test('a brief shows its escaped characters as themselves, and none of them as a mark', () => {
  const root = mount({
    message: message({
      sender: { kind: 'system', systemId: 'octy.brief' },
      bodyText: [
        '**Yours that need you (2)**',
        '',
        '- [web \\#10](https://localhost/10) from octo\\_cat',
        '- [web \\#11](https://localhost/11) \\*now\\* \\_or\\_ \\~\\~never\\~\\~ \\[see\\]\\(https\\://localhost/x\\) C\\:\\\\x',
      ].join('\n'),
    }),
  })
  const [first, second] = [...root.querySelectorAll('li')]
  expect(first?.textContent).toBe('web #10 from octo_cat')
  expect(second?.textContent).toBe('web #11 *now* _or_ ~~never~~ [see](https://localhost/x) C:\\x')
  expect(root.querySelectorAll('li em, li del, li strong')).toHaveLength(0)
  expect(root.querySelectorAll('li a')).toHaveLength(2)
  dispose?.()
  document.body.innerHTML = ''
})

test('a deleted message keeps none of what it carried', () => {
  const [deleted, setDeleted] = createSignal(false)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageRow
        agents={agents}
        artifacts={new Map([['artifact-1', artifact()]])}
        message={message({ artifactIds: ['artifact-1'], deleted: deleted() })}
      />
    ),
    root
  )
  expect(root.textContent).toContain('launch-brief.md')
  setDeleted(true)
  flush()
  expect(root.textContent).toContain('Message deleted')
  expect(root.textContent).not.toContain('launch-brief.md')
})
