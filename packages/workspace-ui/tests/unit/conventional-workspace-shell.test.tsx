// The whole Agent view over a fake API: which page and conversation it shows, and what its window
// shortcuts act on. The DOM is registered before the modules load, as the other tests do.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { createApiClient } = await import('@adea-ai/api-client')
const { workspaceStore } = await import('@adea-ai/state')
const { TooltipProvider } = await import('@adea-ai/ui/components/ui/tooltip')
type WorkspaceDeepLink = import('../../src/conventional-workspace-shell').WorkspaceDeepLink
const { ConventionalWorkspaceShell } = await import('../../src/conventional-workspace-shell')
const { WorkspacePersistenceProvider } = await import('../../src/use-workspace-persistence')
const { publishMachineSelection, publishThisMachineDevice } =
  await import('../../src/machine-selection')
const { fakeRoam } = await import('./roam-fake')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { promisesSettled, until } = await import('./until')
const { headerOption, openHeaderOptions } = await import('./header-options')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
  localStorage.clear()
  sessionStorage.clear()
  // Kept beyond any one view: the next test's workspace has no machine.
  publishMachineSelection('w', { machines: [], choice: null } as never)
  publishThisMachineDevice('w', null)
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
const manyChannelId = (index: number) => `many-${String(index).padStart(4, '0')}`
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

const localPort = { request: async () => ({ handled: false }) }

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
    /** The person has a second workspace, `x`, with no conversations. */
    second?: boolean
    /** The computer's own workspace, with this Pi Roam. */
    own?: ReturnType<typeof ownWorkspace>
    /** An account's workspace on a computer with this Pi Roam. */
    account?: ReturnType<typeof ownWorkspace>
    /** Extra direct conversations, for a large workspace. */
    many?: number
    /** The read state the workspace answers with. */
    readStates?: readonly unknown[]
  }> = {}
) {
  const extra = Array.from({ length: hold.many ?? 0 }, (_, index) =>
    direct(manyChannelId(index + 1), 10 + index)
  )
  const channels: unknown[] = hold.fresh
    ? [projectConversation]
    : [direct('first', 0), projectConversation, direct('second', 2), ...extra]
  let lost = hold.lostStarts ?? 0
  const writes: string[] = []
  const searches: string[] = []
  const [board, setBoard] = createSignal(false)
  const views: string[] = []
  const onScreen: (string | undefined)[] = []
  const [link, setLink] = createSignal<WorkspaceDeepLink>({})
  let refusal: number | undefined
  const answer = (path: string): unknown => {
    if (path.endsWith('/bootstrap'))
      return {
        activeWorkspace: workspace,
        principal: { temporary: true, userId: 'u' },
        workspaces: hold.second
          ? [workspace, { ...workspace, id: 'x', name: 'Side' }]
          : [workspace],
      }
    if (path.endsWith('/workspaces/x/channels')) return { channels: [] }
    if (path.endsWith('/channels')) return { channels }
    if (path.endsWith('/projects')) return [project]
    if (path.endsWith('/agents')) return [agent]
    if (path.endsWith('/artifacts')) return { artifacts: [] }
    if (path.includes('/read-state')) return { readState: hold.readStates ?? [] }
    if (path.endsWith('/search')) {
      searches.push(path)
      return {
        results: [
          { id: 'first', kind: 'channel', label: 'first', secondary: '', workspaceId: 'w' },
          { id: 'second', kind: 'channel', label: 'second', secondary: '', workspaceId: 'w' },
        ],
      }
    }
    const conversation = /\/channels\/([^/]+)\/messages$/u.exec(path)?.[1]
    if (conversation) return { messages: [message(conversation, 1)] }
    const one = /\/channels\/([^/]+)$/u.exec(path)?.[1]
    let channel: unknown
    for (const entry of channels) if ((entry as { id: string }).id === one) channel = entry
    if (channel) return { channel }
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
  const keys: string[] = []
  const prepared: string[] = []
  Object.assign(client, {
    createMessage: async (
      _workspaceId: string,
      id: string,
      input: Readonly<{ bodyText: string; idempotencyKey: string; leadTurn?: true }>
    ) => {
      keys.push(input.idempotencyKey)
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
    ...(hold.own ? { localAgentPort: () => localPort } : {}),
  })
  const computer = hold.own ?? hold.account
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <WorkspacePersistenceProvider owner={() => ({ kind: 'principal', id: 'u' })}>
            <ConventionalWorkspaceShell
              services={
                {
                  client,
                  ...(computer ? { roam: computer.here(), roamHost: computer.roamHost } : {}),
                } as never
              }
              deepLink={link}
              onConsumeDeepLink={() => setLink({})}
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
    channels,
    keys,
    link,
    openLink: setLink,
    /** Reads everything again, answered with `status` instead of the data when one is given. */
    reread: async (status?: number) => {
      refusal = status
      await queryClient.refetchQueries()
      await promisesSettled()
    },
    onScreen,
    prepared,
    searches,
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
const openDialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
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

test('the conversation keys do nothing while a dialog is open over the conversation', async () => {
  const { writes } = mountShell()
  await openConversation('first')
  document.querySelector<HTMLElement>('[aria-label="Open conversation details"]')!.click()
  await until(() => openDialog() !== null, 'the details')
  // A dialog of the conversation's own, with a field in it, as Rename has.
  const field = document.createElement('input')
  openDialog()!.append(field)
  for (const target of [field, openDialog()!]) {
    await press('ArrowDown', { altKey: true, code: 'ArrowDown' }, target)
    expect(shown()).toBe('first')
    await press('f', { code: 'KeyF', ctrlKey: true }, target)
    expect(document.querySelector('[role="combobox"]')).toBeNull()
  }
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey'])
    await press('U', { code: 'KeyU', shiftKey: true, [modifier]: true }, field)
  expect(writes.filter((write) => write.includes('"unread"'))).toEqual([])
  await press('Escape', { code: 'Escape' }, openDialog()!)
  await until(() => openDialog() === null, 'the details to close')
  await press('ArrowDown', { altKey: true, code: 'ArrowDown' })
  expect(shown()).toBe('second')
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

test('a first message that was not sent, and then cleared, stays cleared when the window closes', async () => {
  const send = Promise.withResolvers<void>()
  mountShell({ send: send.promise })
  await startConversation('Plan the launch')
  send.reject(new Error('offline'))
  await until(() => draft('started') === 'Plan the launch', 'the restored draft')
  workspaceStore.getState().setDraft('started', '')
  await promisesSettled()
  window.dispatchEvent(new Event('pagehide'))
  expect(draft('started')).toBe('')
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

test('a link to a conversation that is gone says so and is not applied later', async () => {
  const { link, openLink } = mountShell({ second: true })
  await openConversation('second')
  openLink({ channel: 'gone', workspace: 'w' })
  await until(() => errors().length > 0, 'the notice')
  expect(errors().map(({ title }) => title)).toEqual(['This conversation is no longer available'])
  expect(link()).toEqual({})
  expect(shown()).toBe('second')
})

test('a link to a conversation that is gone does not hold the person in its workspace', async () => {
  const { openLink } = mountShell({ second: true })
  await openConversation('second')
  openLink({ channel: 'gone', workspace: 'w' })
  await promisesSettled()
  await promisesSettled()
  workspaceStore.getState().switchWorkspace('x')
  await promisesSettled()
  await promisesSettled()
  expect(workspaceStore.snapshot().selectedWorkspaceId).toBe('x')
})

test('a link to a conversation the list has not learned of yet opens it', async () => {
  const { channels, link, openLink } = mountShell()
  await openConversation('second')
  channels.push(direct('third', 3))
  openLink({ channel: 'third', workspace: 'w' })
  await until(() => shown() === 'third', 'the linked conversation')
  expect(link()).toEqual({})
  expect(errors()).toEqual([])
})

test('a second stale link followed while the first is looked up is settled too', async () => {
  const { link, openLink } = mountShell()
  await openConversation('second')
  openLink({ channel: 'gone', workspace: 'w' })
  await Promise.resolve()
  openLink({ channel: 'gone-too', workspace: 'w' })
  await until(() => errors().length > 0, 'the notice')
  expect(errors()).toHaveLength(1)
  expect(link()).toEqual({})
})

test('a link whose conversation could not be looked up waits instead of calling it gone', async () => {
  const { link, openLink, reread } = mountShell()
  await openConversation('second')
  await reread(503)
  openLink({ channel: 'gone', workspace: 'w' })
  await promisesSettled()
  await promisesSettled()
  expect(errors()).toEqual([])
  expect(link()).toEqual({ channel: 'gone', workspace: 'w' })
  await reread()
  await until(() => errors().length > 0, 'the notice')
  expect(link()).toEqual({})
})

test('a first message whose workspace was left while its conversation was created is reported', async () => {
  const start = Promise.withResolvers<void>()
  const { sent } = mountShell({ second: true, start: start.promise })
  await startConversation('Plan the launch')
  workspaceStore.getState().switchWorkspace('x')
  await promisesSettled()
  start.resolve()
  await until(() => errors().length > 0, 'the failure')
  expect(errors()).toEqual([
    {
      tone: 'error',
      title: 'Not sent because you switched workspaces. Your draft is kept there.',
      description: 'New conversation',
    },
  ])
  expect(sent).toEqual([])
})

/** The computer's own workspace, whose Pi Roam is there or comes when it is asked for. */
const ownWorkspace = (comes: boolean) => {
  const { roam } = fakeRoam({
    'sessions.models': () => ({ complete: true, providers: [] }),
  })
  const [here, setHere] = createSignal<typeof roam>()
  const asked: (string | undefined)[] = []
  const roamHost = async (action?: string) => {
    asked.push(action)
    if (comes) setHere(() => roam)
    return comes ? { on: true, state: 'ready' } : { on: false }
  }
  return { asked, here, roamHost }
}
const newSession = () => document.querySelector<HTMLElement>('[data-roam-new-session]')
const pressNewConversation = async () => {
  await until(() => openChat() !== undefined, 'the Agents')
  document.querySelector<HTMLElement>('nav button[aria-label="New conversation"]')!.click()
}

test('a new conversation in the computer’s own workspace is a session of its Pi Roam', async () => {
  const own = ownWorkspace(true)
  const { writes } = mountShell({ own })
  await until(() => openChat() !== undefined, 'the Agents')
  workspaceStore.getState().setDraft('new-conversation', 'Plan the launch')
  await pressNewConversation()
  await until(() => newSession() !== null, 'the new session')
  // It was asked for once, and what was typed came along.
  expect(own.asked.filter((action) => action === 'begin')).toHaveLength(1)
  expect(newSession()!.querySelector('textarea')?.value).toBe('Plan the launch')
  expect(draft('new-conversation')).toBe('')
  expect(document.querySelector('[data-new-conversation]')).toBeNull()
  expect(writes).toEqual([])
})

const idea = () =>
  [...document.querySelectorAll<HTMLElement>('button')].find(
    (button) => button.textContent === 'Help me plan my week.'
  )

test('an idea picked at the end of the setup waits in the new session’s message', async () => {
  localStorage.setItem(
    'adea.agent-onboarding.v1',
    JSON.stringify({ version: 1, status: 'in_progress', stage: 'conversation' })
  )
  const { roam } = fakeRoam(
    {
      'sessions.models': () => ({ complete: true, providers: [] }),
      'setup.finish': () => null,
    },
    ({ op, handlers }) => {
      if (op === 'setup.status')
        handlers.onEvent({
          workspace: 'space',
          ready: true,
          providers: [{ provider: 'openai', name: 'OpenAI' }],
          model: { provider: 'openai', model: 'gpt-5.5', thinking: 'medium', offered: true },
          modelEditable: true,
          session: null,
          tour: { step: 'session', finished: false },
        })
    }
  )
  const own = {
    asked: [] as (string | undefined)[],
    here: () => roam,
    roamHost: async () => ({ on: true, state: 'ready' }),
  }
  mountShell({ own })
  await until(() => idea() !== undefined, 'the setup')
  expect(openChat()).toBeUndefined()
  idea()!.click()
  await until(() => newSession() !== null, 'the new session')
  expect(newSession()!.querySelector('textarea')?.value).toBe('Help me plan my week.')
  expect(draft('new-conversation')).toBe('')
})

test('a computer that runs no Pi Roam still starts a conversation', async () => {
  const own = ownWorkspace(false)
  mountShell({ own })
  await pressNewConversation()
  await until(() => document.querySelector('[data-new-conversation]') !== null, 'the page')
  expect(own.asked).toContain('begin')
  expect(newSession()).toBeNull()
})

test('a new conversation in an account’s workspace is one of ADEA, answered by Pi Roam', async () => {
  const own = ownWorkspace(true)
  const { sent } = mountShell({ account: own })
  await startConversation('Plan the launch')
  await until(() => sent.length === 1, 'the message')
  expect(newSession()).toBeNull()
  expect(own.asked).not.toContain('begin')
})

test('a first message is kept when who is in the workspace changes while its conversation is created', async () => {
  const start = Promise.withResolvers<void>()
  const { sent, writes } = mountShell({ start: start.promise })
  await startConversation('Plan the launch')
  workspaceStore.getState().invalidateConversationAudience('w')
  await promisesSettled()
  start.resolve()
  await until(() => errors().length > 0, 'the failure')
  expect(errors().map(({ title }) => title)).toEqual(['Not sent. Your draft is kept.'])
  expect(draft('new-conversation')).toBe('Plan the launch')
  document.querySelector<HTMLFormElement>('[data-new-conversation] form')!.requestSubmit()
  await until(() => sent.length === 1, 'the message')
  const starts = writes.filter((write) => write.startsWith('/api/v1/workspaces/w/channels '))
  expect(starts[1]).toBe(starts[0]!)
})

test('a first message still being sent when its workspace is left does not claim a kept draft', async () => {
  const start = Promise.withResolvers<void>()
  const send = Promise.withResolvers<void>()
  const { sent } = mountShell({ second: true, start: start.promise, send: send.promise })
  await startConversation('Plan the launch')
  await openConversation('second')
  start.resolve()
  await until(() => sent.length === 1, 'the message')
  workspaceStore.getState().switchWorkspace('x')
  await promisesSettled()
  send.reject(new Error('offline'))
  await until(() => errors().length > 0, 'the failure')
  expect(errors()).toEqual([
    {
      tone: 'error',
      title: 'Not sent because you switched workspaces. Your draft is kept there.',
      description: 'Octy',
    },
  ])
})

test('the search palette leaves out a conversation that was just deleted', async () => {
  const { searches } = mountShell()
  await until(() => row('first') !== undefined, 'the Conversations list')
  document
    .querySelector<HTMLElement>('nav button[aria-label="Delete conversation Octy · first"]')!
    .click()
  await until(() => row('first') === undefined, 'the row to go')
  await press('k', { code: 'KeyK', ctrlKey: true })
  await until(() => dialogInput() !== null, 'the palette')
  await until(() => openDialog()?.textContent?.includes('second') === true, 'the conversations')
  expect(openDialog()?.textContent).not.toContain('Octy · first')
  // Nor does the server's own answer, which knows of the delete only once it is sent.
  const input = dialogInput() as HTMLInputElement
  input.value = 'fir'
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(() => searches.length > 0, 'the search')
  await promisesSettled()
  await promisesSettled()
  expect(openDialog()?.textContent).not.toContain('first')
})

test('details left open when the workspace is switched do not come back with another conversation', async () => {
  mountShell({ second: true })
  await openConversation('first')
  document.querySelector<HTMLElement>('[aria-label="Open conversation details"]')!.click()
  await until(() => openDialog() !== null, 'the details')
  workspaceStore.getState().switchWorkspace('x')
  await until(() => openDialog() === null, 'the details to close')
  workspaceStore.getState().switchWorkspace('w')
  await openConversation('second')
  await promisesSettled()
  expect(openDialog()).toBeNull()
})

/** Read state for the large fixture: every conversation read but `many-0003`. */
const manyReadStates = (many: number) =>
  Array.from({ length: many }, (_, index) => ({
    ...record,
    channelId: manyChannelId(index + 1),
    lastReadSequence: 0,
    latestActivityAt: at,
    latestTopLevelSequence: 1,
    manuallyUnread: index === 2,
    threadUnreadCount: 0,
    threads: [],
    topLevelUnreadCount: index === 2 ? 1 : 0,
    unread: index === 2,
  }))

/** Counts `Array.prototype.find` calls over the named list lengths during `action`. */
async function countFindScans(lengths: readonly number[], action: () => void | Promise<void>) {
  const find = spyOn(Array.prototype, 'find')
  const counts = new Map<number, number>()
  try {
    await action()
    for (const context of find.mock.contexts) {
      const length = (context as unknown[]).length
      if (lengths.includes(length)) counts.set(length, (counts.get(length) ?? 0) + 1)
    }
  } finally {
    find.mockRestore()
  }
  return counts
}

test('a selection change projects the selected conversation and read state once across the shell', async () => {
  const many = 80
  const { channels } = mountShell({ many, readStates: manyReadStates(many) })
  await openConversation(manyChannelId(1))
  const selectedId = manyChannelId(3)
  const counts = await countFindScans([channels.length, many], () => {
    workspaceStore.getState().setSelectedChannelId(selectedId)
    flush()
  })
  expect(workspaceStore.snapshot().selectedChannelId).toBe(selectedId)
  await until(
    () => document.querySelector(`[data-message-id="${selectedId}-1"]`) !== null,
    'the selected conversation'
  )
  expect(counts.get(channels.length) ?? 0).toBeGreaterThan(0)
  expect(counts.get(channels.length) ?? 0).toBeLessThanOrEqual(4)
  expect(counts.get(many) ?? 0).toBeLessThanOrEqual(2)
  // The selected conversation's unread entry is projected once and reaches the header.
  await openHeaderOptions()
  expect(headerOption('mark-read')?.textContent).toBe('Mark read')
  expect(shown()).toBe(selectedId)
  // A project conversation the workspace picked still leaves the conversation page for Agents.
  workspaceStore.getState().setSelectedChannelId('project-main')
  await until(() => shown() === 'agents', 'the stranded Agents page')
})

test('an unchanged refresh keeps the selected conversation projections without rescanning', async () => {
  const many = 80
  const { channels, reread } = mountShell({ many, readStates: manyReadStates(many) })
  await openConversation(manyChannelId(1))
  const composer = document.querySelector('textarea')
  const counts = await countFindScans([channels.length, many], async () => {
    await reread()
  })
  expect(counts.get(channels.length) ?? 0).toBeLessThanOrEqual(2)
  expect(counts.get(many) ?? 0).toBeLessThanOrEqual(1)
  expect(workspaceStore.snapshot().selectedChannelId).toBe(manyChannelId(1))
  expect(document.querySelector('textarea')).toBe(composer)
  expect(document.querySelector(`[data-message-id="${manyChannelId(1)}-1"]`)).not.toBeNull()
})
