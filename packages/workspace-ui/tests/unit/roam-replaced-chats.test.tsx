// Which chats Roam took over, and where they are listed.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { createReplacedChats, needsRoam } = await import('../../src/roam/replaced-chats')
const { forgetRoamUsable } = await import('../../src/roam/usable-once')
const { EarlierConversationsList } = await import('../../src/roam/earlier-list')
const { Button } = await import('@adea-ai/ui/components/ui/button')
const { RoamPane } = await import('../../src/roam/roam-pane')
const { ROAM_LIST_SECTIONS } = await import('../../src/roam/areas')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  forgetRoamUsable()
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
  }
}
const show = async (view: () => any) => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(view, host))
  await settle()
  return host
}

const channel = (id: string, change: object = {}) =>
  ({ id, kind: 'direct_agent', agentId: 'octy', lifecycleState: 'active', ...change }) as never

const KEY = { type: 'openai', set: true }
type Provider = Readonly<{ type: string; set: boolean; signInAgain?: boolean }>

/** Roam with this many answers so far: none while it is downloaded or does not start. */
function fakeRoam(first: readonly Provider[] | undefined, spend = 'ok') {
  let providers = first
  const watches = new Set<(event: object) => void>()
  let asked = 0
  return {
    connection: {
      watch: (op: string, _input: object, handlers: { onEvent(event: object): void }) => {
        expect(op).toBe('providers.watch')
        asked += 1
        watches.add(handlers.onEvent)
        if (providers) handlers.onEvent({ providers })
        return () => watches.delete(handlers.onEvent)
      },
      call: async (op: string) => {
        expect(op).toBe('spend.state')
        return { state: spend }
      },
    } as never,
    say(next: readonly Provider[]) {
      providers = next
      for (const tell of watches) tell({ providers })
      flush()
    },
    asked: () => asked,
    watched: () => watches.size,
  }
}

function chats(options: Readonly<{ fake?: ReturnType<typeof fakeRoam>; open?: string }> = {}) {
  const fake = options.fake ?? fakeRoam([KEY])
  let port: object | undefined = {}
  const listeners = new Set<() => void>()
  const [on, setRoam] = createSignal(true)
  const [lead, setLead] = createSignal<string | undefined>('octy')
  const [tasks, setTasks] = createSignal<readonly any[]>([])
  const [open, setOpen] = createSignal<string | undefined>(options.open)
  const [drafts, setDrafts] = createSignal<Readonly<Record<string, string>>>({})
  const client = {
    localAgentPort: () => port,
    onLocalAgentChange: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as never
  const replaced = createRoot((dispose) => {
    disposers.push(dispose)
    return createReplacedChats({
      client: () => client,
      workspaceId: () => 'w1',
      roam: () => (on() ? fake.connection : undefined),
      open,
      drafts,
      lead,
      tasks,
    })
  })
  flush()
  return {
    replaced,
    fake,
    change(run: () => void) {
      run()
      flush()
    },
    setRoam,
    setLead,
    setTasks,
    setOpen,
    setDrafts,
    serve(next: boolean) {
      port = next ? {} : undefined
      for (const listener of listeners) listener()
      flush()
    },
  }
}

test('Roam takes over the one-to-one chats with Octy and nothing else', () => {
  const { replaced, change, setTasks, setLead } = chats()
  expect(replaced.has(channel('c1'))).toBe(true)
  expect(replaced.has(channel('c2', { agentId: 'other' }))).toBe(false)
  expect(replaced.has(channel('c3', { kind: 'group', agentId: undefined }))).toBe(false)
  expect(replaced.has(channel('c4', { kind: 'project' }))).toBe(false)
  expect(replaced.has(channel('c5', { taskId: 't1' }))).toBe(false)
  expect(replaced.has(undefined)).toBe(false)
  // A task that uses a chat keeps it where one can write.
  change(() => setTasks([{ conversation: { channelId: 'c1' } }]))
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.startsWith(undefined)).toBe(true)
  expect(replaced.startsWith('octy')).toBe(true)
  expect(replaced.startsWith('other')).toBe(false)
  // Not before it is known which agent Octy is.
  change(() => setLead(undefined))
  expect(replaced.known()).toBe(false)
  expect(replaced.has(channel('c6', { agentId: undefined }))).toBe(false)
})

test('nothing changes with Roam off or in an account’s workspace', () => {
  const { replaced, change, setRoam, serve } = chats()
  change(() => setRoam(false))
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.startsWith(undefined)).toBe(false)
  change(() => setRoam(true))
  expect(replaced.has(channel('c1'))).toBe(true)
  serve(false)
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.startsWith(undefined)).toBe(false)
})

test('every chat stays as it is until Roam had a key that works', async () => {
  // Downloaded, or failing to start: it says nothing.
  const { replaced, fake } = chats({ fake: fakeRoam(undefined) })
  const stays = async () => {
    await settle()
    expect(replaced.on()).toBe(false)
    expect(replaced.has(channel('c1'))).toBe(false)
    expect(replaced.startsWith(undefined)).toBe(false)
  }
  await stays()
  fake.say([])
  await stays()
  fake.say([{ type: 'openai', set: false }])
  await stays()
  fake.say([{ type: 'openai', set: true, signInAgain: true }])
  await stays()
  fake.say([KEY])
  await settle()
  expect(replaced.has(channel('c1'))).toBe(true)
  expect(replaced.startsWith(undefined)).toBe(true)
  // It is known now, so nothing more is asked.
  expect(fake.watched()).toBe(0)
})

test('once it had a key, Roam keeps the chats without one, also in the next window', async () => {
  const first = chats()
  expect(first.replaced.on()).toBe(true)
  first.fake.say([])
  expect(first.replaced.has(channel('c1'))).toBe(true)
  const next = chats({ fake: fakeRoam([]) })
  await settle()
  expect(next.replaced.has(channel('c1'))).toBe(true)
  expect(next.fake.asked()).toBe(0)
})

test('at the spend limit Roam hides its providers, which still counts as usable', async () => {
  const { replaced } = chats({ fake: fakeRoam([], 'reached') })
  await settle()
  expect(replaced.has(channel('c1'))).toBe(true)
})

test('turned off, every chat can be written to again, and Roam has to show again that it works', async () => {
  const { replaced, change, setRoam } = chats()
  expect(replaced.has(channel('c1'))).toBe(true)
  change(() => {
    forgetRoamUsable()
    setRoam(false)
  })
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.startsWith(undefined)).toBe(false)
  const next = chats({ fake: fakeRoam([]) })
  await settle()
  expect(next.replaced.has(channel('c1'))).toBe(false)
})

const elsewhere = (kept: string | null) => {
  if (kept) localStorage.setItem('adea.roam.usable-once', kept)
  else localStorage.removeItem('adea.roam.usable-once')
  window.dispatchEvent(new StorageEvent('storage', { key: 'adea.roam.usable-once' }))
  flush()
}

test('another window that turned Roam off, or learned that it works, is followed', () => {
  const { replaced } = chats({ fake: fakeRoam([]) })
  elsewhere('["w1"]')
  expect(replaced.has(channel('c1'))).toBe(true)
  elsewhere(null)
  expect(replaced.has(channel('c1'))).toBe(false)
})

test('the chat on screen when Roam takes over goes on, the others are replaced', () => {
  const { replaced, fake, change, setOpen } = chats({ fake: fakeRoam([]), open: 'c1' })
  fake.say([KEY])
  expect(replaced.on()).toBe(true)
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.has(channel('c2'))).toBe(true)
  // It may still be working, so leaving it changes nothing in this window.
  change(() => setOpen('c2'))
  expect(replaced.has(channel('c1'))).toBe(false)
  expect(replaced.has(channel('c2'))).toBe(true)
})

test('a chat with text that was not sent stays until it is sent or cleared', () => {
  const { replaced, fake, change, setDrafts, setOpen } = chats({ fake: fakeRoam([]) })
  change(() => setDrafts({ c1: 'half a thought', c2: 'another', c3: '  ' }))
  fake.say([KEY])
  expect(['c1', 'c2', 'c3'].map((id) => replaced.has(channel(id)))).toEqual([false, false, true])
  change(() => setDrafts({ c1: 'half a thought', c2: '' }))
  expect(replaced.has(channel('c2'))).toBe(true)
  // Sent from the open chat: its answer still comes.
  change(() => setOpen('c1'))
  change(() => setDrafts({ c1: '' }))
  expect(replaced.has(channel('c1'))).toBe(false)
})

test('a chat restored at the start of a window is not taken for one that is in use', () => {
  chats()
  const { replaced } = chats({ open: 'c1' })
  expect(replaced.has(channel('c1'))).toBe(true)
})

test('an account’s workspace is not asked for a key by this rule', () => {
  const { fake, serve, replaced } = chats({ fake: fakeRoam([]) })
  expect(replaced.own()).toBe(true)
  serve(false)
  expect(replaced.own()).toBe(false)
  expect(fake.watched()).toBe(0)
})

const paidBy = (fundingSource: 'byo_api' | 'external_subscription' | 'hq_managed') => ({
  leadModel: { provider: 'openai', providerModel: 'm', fundingSource },
})

test('Roam is needed first by a one-to-one chat that the person pays for', () => {
  expect(needsRoam(paidBy('byo_api'))).toBe(true)
  expect(needsRoam(paidBy('external_subscription'))).toBe(true)
  expect(needsRoam(paidBy('hq_managed'))).toBe(false)
  // Another agent's chat, one without a model yet, and a group.
  expect(needsRoam({})).toBe(false)
  expect(needsRoam({ ...paidBy('byo_api'), groupAgentIds: ['a', 'b'] })).toBe(false)
})

test('a conversation in the list above is not listed under Earlier conversations again', async () => {
  const kept = ['Octy chat', 'Group'].map((title, at) => ({
    id: `c${at}`,
    kind: 'group',
    title,
    updatedAt: `2026-01-0${at + 1}T00:00:00.000Z`,
    lifecycleState: 'active',
    latestSequence: 1,
  }))
  const [above, setAbove] = createSignal(['c1'])
  const root = await show(() => (
    <EarlierConversationsList
      client={{ readLegacyArchive: async () => Response.json({ value: kept }) } as never}
      workspaceId="w1"
      selected={undefined}
      listed={(id) => above().includes(id)}
      onOpen={() => {}}
    />
  ))
  expect(root.textContent).toBe('Octy chat')
  setAbove(['c0', 'c1'])
  await settle()
  expect(root.textContent).toBe('None on this computer')
})

test('a search that finds nothing is announced', async () => {
  const kept = Array.from({ length: 8 }, (_, at) => ({
    id: `c${at}`,
    kind: 'group',
    title: `Chat ${at}`,
    updatedAt: '2026-01-01T00:00:00.000Z',
    lifecycleState: 'active',
    latestSequence: 1,
  }))
  const root = await show(() => (
    <EarlierConversationsList
      client={{ readLegacyArchive: async () => Response.json({ value: kept }) } as never}
      workspaceId="w1"
      selected={undefined}
      onOpen={() => {}}
    />
  ))
  // A region that arrives with its words is not read out.
  const status = root.querySelector('[role="status"]')!
  expect(status.textContent).toBe('')
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'zebra'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(status.textContent).toBe('Nothing found')
})

test('the host says what shows after an earlier conversation is left', async () => {
  let left = 0
  const root = await show(() => (
    <RoamPane
      host={
        {
          opened: () => ({ kind: 'section', section: 'earlier', item: { id: 'c1' } }),
          open: () => {
            throw new Error('opened')
          },
          roam: () => ({}),
          sessions: { value: () => undefined, ended: () => undefined, retry: () => {} },
        } as never
      }
      client={{} as never}
      workspaceId="w1"
      onBack={() => (left += 1)}
      sections={[
        {
          ...ROAM_LIST_SECTIONS[0]!,
          page: (props) => (
            <Button type="button" onClick={() => props.onBack()}>
              back
            </Button>
          ),
        },
      ]}
    />
  ))
  root.querySelector('button')!.click()
  expect(left).toBe(1)
})
