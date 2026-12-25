// The whole Agent view over a fake API: which page and conversation it shows, and what its window
// shortcuts act on. The DOM is registered before the modules load, as the other tests do.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { createApiClient } = await import('@adea-ai/api-client')
const { workspaceStore } = await import('@adea-ai/state')
const { TooltipProvider } = await import('@adea-ai/ui/components/ui/tooltip')
const { ConventionalWorkspaceShell } = await import('../../src/conventional-workspace-shell')
const { WorkspacePersistenceProvider } = await import('../../src/use-workspace-persistence')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = '2026-12-01T00:00:00.000Z'
const record = { createdAt: at, updatedAt: at, version: 1, workspaceId: 'w' }
const workspace = {
  accent: null,
  id: 'w',
  logo: { kind: 'monogram' },
  name: 'Work',
  scene: 'work',
  sortOrder: 0,
  updatedAt: at,
  version: 1,
}
const agent = {
  ...record,
  id: 'octy',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Octy',
  profile: { id: 'p', revision: 1, version: '1' },
  revision: 1,
  status: 'active',
}
const project = {
  ...record,
  iconKey: 'folder',
  id: 'project',
  lifecycleState: 'active',
  name: 'Project',
  sortOrder: 0,
}
const direct = (id: string, sortOrder: number) => ({
  ...record,
  agentId: 'octy',
  id,
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [],
  sortOrder,
  title: id,
  visibility: 'participants',
})
/** A project's own conversation: in the channel list, not in Agent view's Conversations. */
const projectConversation = {
  ...direct('project-main', 1),
  agentId: undefined,
  isPrimaryProjectChannel: true,
  kind: 'project',
  projectId: project.id,
}
const message = (channelId: string, sequence: number) => ({
  ...record,
  artifactIds: [],
  bodyText: `${channelId} message ${sequence}`,
  channelId,
  deleted: false,
  id: `${channelId}-${sequence}`,
  mentions: [],
  sender: { kind: 'user', userId: 'u' },
  sequence,
})

/** Mounts the shell on a workspace with a project conversation between two direct ones. */
function mountShell(
  hold: Readonly<{
    channels?: Promise<void>
    /** The Agent has no conversation yet. */
    fresh?: boolean
    /** Conversations are created, and their first answers are lost. */
    lostStarts?: number
    /** Held until it settles; one that rejects fails the start. */
    start?: Promise<void>
    /** Held until it settles; one that rejects fails the send. */
    send?: Promise<void>
  }> = {}
) {
  const channels: unknown[] = hold.fresh
    ? [projectConversation]
    : [direct('first', 0), projectConversation, direct('second', 2)]
  let lost = hold.lostStarts ?? 0
  const writes: string[] = []
  const [board, setBoard] = createSignal(false)
  const views: string[] = []
  const onScreen: (string | undefined)[] = []
  let refusal: number | undefined
  const answer = (path: string): unknown => {
    if (path.endsWith('/bootstrap'))
      return {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'u' },
        workspaces: [workspace],
      }
    if (path.endsWith('/channels')) return { channels }
    if (path.endsWith('/projects')) return [project]
    if (path.endsWith('/agents')) return [agent]
    if (path.endsWith('/artifacts')) return { artifacts: [] }
    if (path.includes('/read-state')) return { readState: [] }
    const conversation = /\/channels\/([^/]+)\/messages$/u.exec(path)?.[1]
    if (conversation) return { messages: [message(conversation, 1)] }
    // Nothing else is kept here: no machine, keys or models.
    return path.endsWith('/tasks') ? [] : undefined
  }
  const client = createApiClient({
    baseUrl: 'http://localhost/api',
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input, 'http://localhost')
      if (init?.method && init.method !== 'GET' && !pathname.endsWith('/bootstrap'))
        writes.push(`${pathname} ${typeof init.body === 'string' ? init.body : ''}`)
      if (pathname.endsWith('/channels')) await hold.channels
      if (init?.method === 'POST' && pathname.endsWith('/channels')) {
        await hold.start
        const started = { ...direct('started', 3), title: 'Direct conversation' }
        if (!channels.some((entry) => (entry as { id: string }).id === started.id))
          channels.push(started)
        if (lost-- > 0) throw new TypeError('The connection closed')
        return Response.json({ channel: started })
      }
      const found = refusal === undefined ? answer(pathname) : undefined
      return found === undefined
        ? Response.json({ error: 'refused' }, { status: refusal ?? 404 })
        : Response.json(found)
    }) as typeof fetch,
  })
  // A message is sealed for a machine, which there is none of here.
  const sent: string[] = []
  const prepared: string[] = []
  Object.assign(client, {
    createMessage: async (
      _workspaceId: string,
      id: string,
      input: Readonly<{ bodyText: string; leadTurn?: true }>
    ) => {
      sent.push(`${id}: ${input.bodyText}${input.leadTurn ? ' (lead turn)' : ''}`)
      await hold.send
      return {
        message: { ...message(id, 2), bodyText: input.bodyText },
        leadTurn: { intentId: `intent-${id}`, messageId: `${id}-2` },
      }
    },
    getChannelLeadTurn: async () => ({ leadTurn: null }),
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepared.push(intentId)
      throw new Error('no machine')
    },
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <WorkspacePersistenceProvider owner={() => ({ kind: 'principal', id: 'u' })}>
            <ConventionalWorkspaceShell
              services={{ client } as never}
              deepLink={() => ({})}
              onConsumeDeepLink={() => undefined}
              onConversationShown={(channelId) => onScreen.push(channelId)}
              taskBoardOnly={board()}
              onViewChange={(view) => views.push(view)}
            />
          </WorkspacePersistenceProvider>
        </TooltipProvider>
      </QueryClientProvider>
    ),
    document.body
  )
  return {
    /** Reads everything again, answered with `status` instead of the data when one is given. */
    reread: async (status?: number) => {
      refusal = status
      await queryClient.refetchQueries()
      await promisesSettled()
    },
    onScreen,
    prepared,
    sent,
    showBoard: setBoard,
    views,
    writes,
  }
}

const press = async (
  key: string,
  init: KeyboardEventInit = {},
  target: Element = document.body
) => {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init })
  )
  await promisesSettled()
}
/** The shortcut in every platform's spelling: only the one this runner uses matches. */
const pressMarkUnread = async () => {
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey'])
    await press('U', { code: 'KeyU', shiftKey: true, [modifier]: true })
}
const row = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('nav button')].find((button) =>
    button.textContent?.includes(title)
  )
const shown = () => {
  const { activeSurface, selectedChannelId } = workspaceStore.snapshot()
  return activeSurface === 'conversation' ? selectedChannelId : activeSurface
}
const openConversation = async (title: string) => {
  await until(() => row(title) !== undefined, 'the Conversations list')
  row(title)!.click()
  await until(() => document.querySelector(`[data-message-id="${title}-1"]`) !== null, title)
}
const openChat = () =>
  [...document.querySelectorAll<HTMLElement>('button')].find(
    (button) => button.textContent === 'Open chat'
  )
const dialogInput = () => document.querySelector<HTMLElement>('[role="dialog"] input')

test('next and previous conversation follow the list, never a project conversation outside it', async () => {
  mountShell()
  await until(() => row('second') !== undefined, 'the Conversations list')
  // The workspace has picked its project's conversation under the Agents page.
  await until(() => workspaceStore.snapshot().selectedChannelId === 'project-main', 'the pick')
  expect(shown()).toBe('agents')
  const visited: (string | null)[] = []
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp']) {
    await press(key, { altKey: true, code: key })
    visited.push(shown())
  }
  expect(visited).toEqual(['first', 'second', 'first', 'second'])
})

test('on the Agents page, mark unread and find leave the conversation underneath alone', async () => {
  const { writes } = mountShell()
  await until(() => workspaceStore.snapshot().selectedChannelId === 'project-main', 'the pick')
  await until(() => row('first') !== undefined, 'the Conversations list')
  await pressMarkUnread()
  await press('f', { code: 'KeyF', ctrlKey: true })
  expect(writes.filter((write) => write.includes('/read-state/'))).toEqual([])
  expect(workspaceStore.snapshot().activeSurface).toBe('agents')
  expect(dialogInput()).toBeNull()

  await openConversation('first')
  await pressMarkUnread()
  expect(writes.filter((write) => write.includes('"unread"'))).toEqual([
    '/api/v1/workspaces/w/read-state/channels/first {"action":"unread"}',
  ])
})

test('the host is told which conversation is on screen, never one underneath another page', async () => {
  const { onScreen, showBoard } = mountShell()
  await until(() => workspaceStore.snapshot().selectedChannelId === 'project-main', 'the pick')
  expect(onScreen.filter(Boolean)).toEqual([])
  await openConversation('first')
  expect(onScreen.at(-1)).toBe('first')
  await openConversation('second')
  expect(onScreen.at(-1)).toBe('second')
  showBoard(true)
  await promisesSettled()
  expect(onScreen.at(-1)).toBeUndefined()
  showBoard(false)
  await promisesSettled()
  expect(onScreen.at(-1)).toBe('second')
  dispose?.()
  dispose = undefined
  expect(onScreen.at(-1)).toBeUndefined()
})

test('Escape closes the search palette, and only a later one the thread behind it', async () => {
  mountShell()
  await openConversation('first')
  const thread = () => workspaceStore.snapshot().threadRootMessageId
  workspaceStore.getState().setThreadRootMessageId('first-1')
  await until(() => document.querySelector('[data-conventional-thread]') !== null, 'the thread')
  await press('k', { code: 'KeyK', ctrlKey: true })
  await until(() => dialogInput() !== null, 'the palette')
  await press('Escape', { code: 'Escape' }, dialogInput()!)
  await until(() => dialogInput() === null, 'the palette to close')
  expect(thread()).toBe('first-1')
  // An input method cancelling its composition keeps the thread too.
  await press('Escape', { code: 'Escape', isComposing: true })
  expect(thread()).toBe('first-1')
  await press('Escape', { code: 'Escape' })
  expect(thread()).toBeNull()
})

test('a failed re-read of the workspace leaves the open conversation and the list in place', async () => {
  const { reread } = mountShell()
  await openConversation('first')
  const composer = document.querySelector('textarea')
  await reread(503)
  expect(shown()).toBe('first')
  expect(document.querySelector('[data-message-id="first-1"]')).not.toBeNull()
  // The same composer, so what it holds (attachments, the cursor) is not lost.
  expect(document.querySelector('textarea')).toBe(composer)
  expect(row('second')).toBeDefined()
  await reread()
  expect(document.querySelector('textarea')).toBe(composer)
})

test('a re-read the server refuses takes the workspace off the screen', async () => {
  const { reread } = mountShell()
  await openConversation('first')
  await reread(403)
  expect(document.querySelector('[data-message-id="first-1"]')).toBeNull()
  expect(row('second')).toBeUndefined()
})

test('Open chat on an Agent goes to its ongoing conversation, even before the list has loaded', async () => {
  let release!: () => void
  mountShell({ channels: new Promise((resolve) => (release = resolve)) })
  await until(() => openChat() !== undefined, 'the Agent card')
  openChat()!.click()
  await promisesSettled()
  release()
  await until(() => shown() === 'first', 'the ongoing conversation')
  expect(workspaceStore.snapshot().newConversationOpen).toBe(false)
})

test('a remembered conversation says it is loading until the list has loaded', async () => {
  mountShell()
  await openConversation('first')
  dispose?.()
  document.body.innerHTML = ''
  let release!: () => void
  mountShell({ channels: new Promise((resolve) => (release = resolve)) })
  await until(() => document.querySelector('#workspace-main') !== null, 'the workspace')
  await promisesSettled()
  expect(shown()).toBe('first')
  expect(document.querySelector('#workspace-main [role="progressbar"]')).not.toBeNull()
  release()
  await until(
    () => document.querySelector('[data-message-id="first-1"]') !== null,
    'the conversation'
  )
})

/** Opens New conversation, writes `text` in it and sends it. */
const startConversation = async (text: string) => {
  await until(() => openChat() !== undefined, 'the Agents')
  document.querySelector<HTMLElement>('nav button[aria-label="New conversation"]')!.click()
  await until(
    () => document.querySelector('[data-new-conversation] textarea:not([disabled])') !== null,
    'the new conversation'
  )
  workspaceStore.getState().setDraft('new-conversation', text)
  await promisesSettled()
  document.querySelector<HTMLFormElement>('[data-new-conversation] form')!.requestSubmit()
  await promisesSettled()
}
const errors = () => recordedToasts.filter(({ tone }) => tone === 'error')
const draft = (id: string) => workspaceStore.snapshot().drafts[id] ?? ''

test('a conversation left while it is being created is sent without coming back to it', async () => {
  const start = Promise.withResolvers<void>()
  const { prepared, sent } = mountShell({ start: start.promise })
  await startConversation('Plan the launch')
  await openConversation('second')
  start.resolve()
  await until(() => sent.length === 1, 'the message')
  expect(sent).toEqual(['started: Plan the launch (lead turn)'])
  // Prepared, as its own view would, and never started.
  await until(() => prepared.length === 1, 'the preparation')
  expect(prepared).toEqual(['intent-started'])
  expect(shown()).toBe('second')
  expect(draft('new-conversation')).toBe('')
  expect(errors()).toEqual([])
  // Opened later, it is not sent a second time.
  await until(() => row('Octy') !== undefined, 'the new row')
  workspaceStore.getState().setSelectedChannelId('started')
  await promisesSettled()
  await promisesSettled()
  expect(sent).toHaveLength(1)
})

test('a conversation left while it is being created says when its message was not sent', async () => {
  const start = Promise.withResolvers<void>()
  const send = Promise.withResolvers<void>()
  mountShell({ start: start.promise, send: send.promise })
  await startConversation('Plan the launch')
  await openConversation('second')
  start.resolve()
  send.reject(new Error('offline'))
  await until(() => errors().length > 0, 'the failure')
  expect(errors()).toEqual([
    { tone: 'error', title: 'Not sent. Your draft is kept.', description: 'Octy' },
  ])
  expect(shown()).toBe('second')
  expect(draft('started')).toBe('Plan the launch')
})

test('a conversation that could not be created after it was left says so', async () => {
  const start = Promise.withResolvers<void>()
  mountShell({ start: start.promise })
  await startConversation('Plan the launch')
  await openConversation('second')
  start.reject(new Error('offline'))
  await until(() => errors().length > 0, 'the failure')
  expect(errors()).toEqual([
    { tone: 'error', title: 'Not sent. Your draft is kept.', description: 'New conversation' },
  ])
  expect(draft('new-conversation')).toBe('Plan the launch')
})

test('a conversation created while Kanban shows does not leave Kanban', async () => {
  const start = Promise.withResolvers<void>()
  const { sent, showBoard, views } = mountShell({ start: start.promise })
  await startConversation('Plan the launch')
  showBoard(true)
  await promisesSettled()
  start.resolve()
  await until(() => sent.length === 1, 'the message')
  expect(views).toEqual([])
  expect(shown()).toBe('started')
})

test('a topic started from an Agent card does not pull back a person who has gone elsewhere', async () => {
  const start = Promise.withResolvers<void>()
  const { writes } = mountShell({ start: start.promise })
  await until(() => openChat() !== undefined, 'the Agent card')
  const card = document.querySelector<HTMLElement>('[data-agent-card]')!
  const named = [...card.querySelectorAll<HTMLElement>('button')].find((button) =>
    /new/iu.test(`${button.textContent} ${button.getAttribute('aria-label')}`)
  )!
  named.click()
  await until(() => card.querySelector('input[name="topic"]') !== null, 'the topic field')
  card.querySelector<HTMLInputElement>('input[name="topic"]')!.value = 'Launch'
  card.querySelector('form')!.requestSubmit()
  await until(() => writes.some((write) => write.includes('"Launch"')), 'the start')
  await openConversation('second')
  start.resolve()
  await until(() => row('Octy') !== undefined, 'the new row')
  await promisesSettled()
  expect(shown()).toBe('second')
})

test('Open chat and the conversation keys pass over a conversation that was just deleted', async () => {
  mountShell()
  await until(() => row('first') !== undefined, 'the Conversations list')
  document
    .querySelector<HTMLElement>('nav button[aria-label="Delete conversation Octy · first"]')!
    .click()
  await until(() => row('first') === undefined, 'the row to go')
  openChat()!.click()
  await until(() => shown() !== 'agents', 'the chat')
  expect(shown()).toBe('second')
  await press('ArrowDown', { altKey: true, code: 'ArrowDown' })
  expect(shown()).toBe('second')
})

test('sending again after the answer to a first conversation was lost asks for the same one', async () => {
  const { reread, sent, writes } = mountShell({ fresh: true, lostStarts: 1 })
  await startConversation('Plan the launch')
  await until(() => errors().length > 0, 'the failure')
  // The list learns of the conversation that was created after all.
  await reread()
  document.querySelector<HTMLFormElement>('[data-new-conversation] form')!.requestSubmit()
  await until(() => sent.length === 1, 'the message')
  const starts = writes.filter((write) => write.startsWith('/api/v1/workspaces/w/channels '))
  expect(starts).toHaveLength(2)
  // A repeated request that differs in anything, its title too, is refused.
  expect(starts[1]).toBe(starts[0]!)
})
