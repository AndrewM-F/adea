// First run, model tools and earlier conversations on Roam, each over a connection held in memory.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { RoamSetupCard } = await import('../../src/roam/setup-card')
const { RoamModelToolsSettings } = await import('../../src/roam/model-tools-settings')
const { createEarlierConversations } = await import('../../src/roam/earlier-archive')
const { EarlierConversation, EarlierConversationPage } =
  await import('../../src/roam/earlier-conversations')
const { EarlierConversationsList } = await import('../../src/roam/earlier-list')
const { ROAM_LIST_SECTIONS } = await import('../../src/roam/areas')
const { RoamHomeSetup } = await import('../../src/roam/home-setup')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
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
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent)?.trim() === label
  )
const focused = () => document.activeElement
const text = () => document.body.textContent ?? ''

/** A Roam connection in memory: one watch, and the calls it was asked for. */
function roam<Event extends object>(
  first: Event | undefined,
  answer: (op: string, input: any) => unknown = () => null
) {
  const calls: Array<{ op: string; input: any }> = []
  const watchers = new Set<any>()
  const spenders = new Set<any>()
  let spend = { state: 'open', spentUsd: 1, capUsd: 50, unpricedTokens: 0 }
  let value = first
  const connection = {
    call: async (op: string, input: any) => {
      calls.push({ op, input })
      return answer(op, input)
    },
    watch: (op: string, _input: any, handlers: any) => {
      if (op === 'spend.watch') {
        spenders.add(handlers)
        handlers.onEvent(spend)
        return () => spenders.delete(handlers)
      }
      watchers.add(handlers)
      if (value) handlers.onEvent(value)
      return () => watchers.delete(handlers)
    },
  }
  return {
    connection: connection as any,
    calls,
    asked: (op: string) => calls.filter((each) => each.op === op),
    watching: () => watchers.size,
    async emit(change: Partial<Event>) {
      value = { ...value!, ...change }
      for (const each of watchers) each.onEvent(value)
      await settle()
    },
    async spent(change: Partial<typeof spend>) {
      spend = { ...spend, ...change }
      for (const each of spenders) each.onEvent(spend)
      await settle()
    },
    async end(error: Error) {
      for (const each of watchers) each.onEnd(error)
      await settle()
    },
  }
}

const fresh = {
  workspace: 'ws',
  ready: true,
  providers: [] as { provider: string; name: string }[],
  model: null as null | { provider: string; model: string; thinking: string; offered: boolean },
  modelEditable: true,
  session: null as null | { workspace: string; name: string },
  tour: { step: null, finished: false } as null | { step: string | null; finished: boolean },
}
const provider = { provider: 'p1', name: 'Example AI' }
const chosen = { provider: 'p1', model: 'example-large', thinking: 'medium', offered: true }
const offers = [
  {
    ...provider,
    models: [
      { model: 'example-large', name: 'Example Large', reasoning: true, contextWindow: 200_000 },
      { model: 'example-small', name: 'Example Small', reasoning: false, contextWindow: 32_000 },
    ],
  },
]

async function setup(status: typeof fresh, options: { online?: boolean; answer?: any } = {}) {
  const source = roam(
    status,
    options.answer ??
      ((op: string) =>
        op === 'setup.models'
          ? offers
          : op === 'setup.openSession'
            ? { workspace: 'session-1', created: true }
            : null)
  )
  const opened: string[] = []
  let connects = 0
  await show(() => (
    <RoamSetupCard
      connection={source.connection}
      online={options.online}
      onConnectProvider={() => {
        connects += 1
      }}
      onOpenSession={(workspace) => opened.push(workspace)}
    />
  ))
  return { ...source, opened, connects: () => connects }
}
const switches = () => [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')]
const isOn = (each: HTMLInputElement) => each.checked || each.ariaChecked === 'true'
const at = (sequence: number) => new Date(Date.UTC(2026, 10, 3, 9, sequence)).toISOString()
const ids = () =>
  [...document.querySelectorAll('[role="log"] [data-message-id]')].map((each) =>
    each.getAttribute('data-message-id')
  )
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `m${from + index}`)
const answer = (value: unknown) =>
  value === undefined
    ? Response.json({ code: 'not_found' }, { status: 404 })
    : Response.json({ source: 'legacy_archive', value })
/** A message as the archive of the machine serves it. */
const message = (sequence: number, more: object = {}) => ({
  id: `m${sequence}`,
  channelId: 'c1',
  sequence,
  sender: sequence % 2 ? { kind: 'user' } : { kind: 'agent', agentId: 'a1' },
  ...(sequence % 2 ? {} : { senderName: 'Release helper' }),
  text: `Message ${sequence}`,
  replies: 0,
  mentions: [],
  deleted: false,
  createdAt: at(sequence),
  updatedAt: at(sequence),
  version: 1,
  ...more,
})
const channel = (id: string, latestSequence: number, updatedAt = at(1)) => ({
  id,
  kind: 'direct_agent',
  title: `Chat ${id}`,
  lifecycleState: 'active',
  updatedAt,
  latestSequence,
})

const stepNow = () =>
  document.querySelector('[data-setup-step][data-state="now"]')?.getAttribute('data-setup-step')

describe('setting up on Home', () => {
  test('at the spend cap it asks for no provider, and goes away once the cap is raised', async () => {
    const done = {
      ...fresh,
      providers: [provider],
      model: chosen,
      session: { workspace: 's', name: 'S' },
    }
    const on = await setup(done)
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
    await on.spent({ state: 'reached', spentUsd: 51 })
    await on.emit({ providers: [], model: { ...chosen, offered: false } })
    expect(text()).toContain('Spend cap reached')
    expect(text()).toContain('$51.00 of the $50.00')
    expect(text()).not.toContain('Connect')
    expect(on.asked('setup.reach')).toEqual([])
    window.location.hash = ''
    button('Raise the spend cap')!.click()
    expect(window.location.hash).toBe('#settings/machine-octy')
    await on.emit({ providers: [provider], model: chosen })
    await on.spent({ state: 'open', capUsd: 100 })
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
  })

  test('a model chosen before is shown by its name, not its id', async () => {
    const on = await setup({ ...fresh, providers: [provider], model: chosen })
    expect(stepNow()).toBe('session')
    expect(on.asked('setup.models')).toHaveLength(1)
    expect(text()).toContain('Example Large')
    expect(text()).not.toContain('example-large')
  })

  test('goes from nothing to a first conversation, and keeps the place in Roam', async () => {
    const on = await setup(fresh)
    expect(stepNow()).toBe('provider')
    expect(on.asked('setup.reach').at(-1)?.input).toEqual({ step: 'provider' })
    button('Connect')!.focus()
    button('Connect')!.click()
    expect(on.connects()).toBe(1)

    await on.emit({ providers: [provider] })
    expect(stepNow()).toBe('model')
    // The control of a finished step is gone; the keyboard goes on from that step.
    expect(document.querySelector('[data-setup-step="provider"]')!.contains(focused())).toBe(true)
    expect(on.asked('setup.models')).toHaveLength(1)
    // Nothing is chosen for the person.
    expect(on.asked('setup.setModel')).toHaveLength(0)

    await on.emit({ model: chosen })
    expect(stepNow()).toBe('session')
    // Named as in the picker, and not read a second time.
    expect(text()).toContain('Example Large')
    expect(on.asked('setup.models')).toHaveLength(1)
    button('Start')!.click()
    button('Start')!.click()
    await settle()
    expect(on.asked('setup.openSession')).toHaveLength(1)
    expect(on.opened).toEqual(['session-1'])

    await on.emit({ session: { workspace: 'session-1', name: 'New session' } })
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
  })

  test('is not shown to someone who already has everything, and changes nothing for them', async () => {
    const on = await setup({
      ...fresh,
      providers: [provider],
      model: chosen,
      session: { workspace: 'old', name: 'Release notes' },
    })
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
    expect(on.calls).toEqual([])
  })

  test('can be skipped and continued at the step that is really next', async () => {
    const on = await setup({ ...fresh, providers: [provider] })
    button('Skip for now')!.click()
    await settle()
    expect(on.asked('setup.finish')).toHaveLength(1)
    await on.emit({ tour: { step: 'defaults', finished: true } })
    expect(text()).toContain('Finish setting up')
    expect(stepNow()).toBeUndefined()

    button('Continue')!.click()
    await settle()
    expect(stepNow()).toBe('model')
    expect(on.asked('setup.finish')).toHaveLength(1)
  })

  test('once skipped, says what is really missing', async () => {
    const tour = { step: 'provider', finished: true }
    const on = await setup({ ...fresh, providers: [provider], tour })
    expect(text()).toContain('Agents need a provider and a model')
    await on.emit({ model: chosen })
    expect(text()).not.toContain('Agents need a provider and a model')
    expect(text()).toContain('Start your first conversation')
  })

  test('shows the whole name of each step on a phone', async () => {
    await setup(fresh)
    const names = [...document.querySelectorAll('[data-slot="item-title"]')]
    expect(names).toHaveLength(3)
    for (const name of names) expect(name.classList.contains('whitespace-normal')).toBe(true)
  })

  test('offline says why a provider cannot be added, and does not try', async () => {
    const on = await setup(fresh, { online: false })
    expect(text()).toContain('You are offline')
    expect(button('Connect')!.disabled || button('Connect')!.ariaDisabled === 'true').toBe(true)
    button('Connect')!.click()
    expect(on.connects()).toBe(0)
  })

  test('does not call a list that is still loading an empty one', async () => {
    const on = await setup({ ...fresh, ready: false })
    expect(stepNow()).toBeUndefined()
    expect(on.calls).toEqual([])
    await on.emit({ ready: true })
    expect(stepNow()).toBe('provider')
  })

  test('asks for another model when the chosen one is gone', async () => {
    await setup({ ...fresh, providers: [provider], model: { ...chosen, offered: false } })
    expect(stepNow()).toBe('model')
    expect(text()).toContain('example-large is no longer available')
  })

  test('says why a conversation did not start, never the raw error', async () => {
    const on = await setup(
      { ...fresh, providers: [provider], model: chosen },
      {
        answer: () => {
          throw new RoamError('conflict', 'no_model')
        },
      }
    )
    button('Start')!.click()
    await settle()
    expect(on.opened).toEqual([])
    expect(recordedToasts.at(-1)).toMatchObject({
      tone: 'error',
      title: 'The conversation did not start',
      description: 'Choose a model first.',
    })
  })

  test('says who chooses the model when it is not this person, and still offers Skip', async () => {
    await setup({ ...fresh, providers: [provider], modelEditable: false })
    expect(stepNow()).toBe('model')
    expect(text()).toContain('Waiting for an owner')
    expect(button('Skip for now')).toBeDefined()
  })

  test('has no tour and no choice of model for a guest', async () => {
    const on = await setup({ ...fresh, providers: [provider], modelEditable: false, tour: null })
    expect(button('Skip for now')).toBeUndefined()
    expect(text()).toContain('A workspace owner chooses the model here.')
    expect(on.asked('setup.reach')).toEqual([])
  })

  test('hides while Roam is off, and offers another try when the read stops', async () => {
    const on = await setup(fresh)
    await on.end(new RoamError('unavailable'))
    expect(text()).toContain('Setup could not be read')
    button('Try again')!.click()
    await settle()
    expect(stepNow()).toBe('provider')
    await on.end(new RoamError('off'))
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
  })

  test('says that it lost track when the read stops after everything was done', async () => {
    const on = await setup({
      ...fresh,
      providers: [provider],
      model: chosen,
      session: { workspace: 's', name: 'S' },
    })
    await on.end(new RoamError('forbidden'))
    expect(text()).toContain('Setup could not be read')
    button('Try again')!.click()
    await settle()
    expect(document.querySelector('[data-roam-setup]')).toBeNull()
  })

  test('stops reading when it leaves the screen', async () => {
    const on = await setup(fresh)
    expect(on.watching()).toBe(1)
    for (const dispose of disposers.splice(0)) dispose()
    await settle()
    expect(on.watching()).toBe(0)
  })
})

const notStarted = async () => ({ on: true, state: 'failed', code: 'offline' }) as const

test('keys that can’t be read come before every step, also when all is set up', async () => {
  const file = '/home/ada/.adea/roam/.default.secrets-key-1f/key'
  const all = {
    ...fresh,
    providers: [provider],
    model: chosen,
    session: { workspace: 's', name: 'First' },
    vault: { problem: 'missing', file } as { problem: string; file: string } | null,
  }
  const { emit } = await setup(all)
  expect(text()).toContain('Saved keys can’t be read')
  expect(text()).toContain(file)
  expect(text()).not.toContain('Connect a provider')
  await emit({ vault: null } as object)
  expect(document.querySelector('[data-roam-setup]')).toBeNull()
})

test('what waits for a Roam that did not start says so, and comes back with it', async () => {
  const source = roam<any>(undefined)
  await show(() => (
    <>
      <RoamSetupCard
        connection={source.connection}
        host={notStarted}
        onConnectProvider={() => {}}
        onOpenSession={() => {}}
      />
      <RoamModelToolsSettings connection={source.connection} host={notStarted} />
    </>
  ))
  expect(text().match(/Pi Roam isn’t running/g)).toHaveLength(2)
  expect(text()).toContain('Connect to the internet')
  window.location.hash = ''
  button('Open Machines')!.click()
  expect(window.location.hash).toBe('#settings/machines')
  await source.emit({ ...fresh, on: [], editable: true, inherited: false })
  expect(text()).not.toContain('isn’t running')
  expect(stepNow()).toBe('provider')
})

const titles = () =>
  [...document.querySelectorAll('[data-conventional-nav-item]')].map((row) => row.textContent)

async function home(served: boolean) {
  const source = roam({ ...fresh, providers: [provider], model: chosen }, (op: string) =>
    op === 'setup.models'
      ? offers
      : {
          workspace: 'session-1',
          created: true,
        }
  )
  let shown = 0
  await show(() => (
    <RoamHomeSetup
      roam={served ? source.connection : undefined}
      workspaceId="wrk_1"
      onConnectProvider={() => {}}
      onShowAgent={() => {
        shown += 1
      }}
    />
  ))
  return { shown: () => shown, source }
}

describe('the card on Home', () => {
  test('is not there, and asks Roam nothing, while Roam is off', async () => {
    const { source } = await home(false)
    expect(source.watching()).toBe(0)
    expect(text()).toBe('')
  })

  test('opens the first conversation in Agent view', async () => {
    const { shown } = await home(true)
    button('Start')!.click()
    await settle()
    expect(shown()).toBe(1)
  })
})

describe('model tools', () => {
  const off = { available: true, inherited: true, editable: false, on: [] as string[] }

  test('are off, and show on only once Roam confirms', async () => {
    const on = roam(off, () => ({ on: ['images'] }))
    await show(() => <RoamModelToolsSettings connection={on.connection} workspace="ws" />)
    expect(switches().map(isOn)).toEqual([false, false])
    switches()[0]!.click()
    await settle()
    expect(on.calls).toEqual([
      { op: 'modelTools.enable', input: { workspace: 'ws', tool: 'images' } },
    ])
    await on.emit({ on: ['images'], inherited: false, editable: true })
    expect(switches().map(isOn)).toEqual([true, false])
    switches()[0]!.click()
    await settle()
    expect(on.calls.at(-1)).toEqual({
      op: 'modelTools.disable',
      input: { workspace: 'ws', tool: 'images' },
    })
  })

  test('stay off when paid work is refused, and say so', async () => {
    const on = roam(off, () => {
      throw new RoamError('forbidden', 'workspace_spend_unavailable')
    })
    await show(() => <RoamModelToolsSettings connection={on.connection} />)
    switches()[1]!.click()
    await settle()
    expect(switches().map(isOn)).toEqual([false, false])
    expect(recordedToasts.at(-1)?.description).toBe(
      'Agents can only pay with your own provider key here.'
    )
  })

  test('say that the money ran out, not that access is missing', async () => {
    for (const [reason, said] of [
      ['spend_limit_reached', 'Your spending limit is reached. Raise it in Settings first.'],
      ['spend_not_counted', 'What was spent isn’t known here, so this can’t be changed now.'],
    ] as const) {
      const on = roam(off, () => {
        throw new RoamError('forbidden', reason)
      })
      await show(() => <RoamModelToolsSettings connection={on.connection} />)
      switches().at(-1)!.click()
      await settle()
      expect(recordedToasts.at(-1)?.description).toBe(said)
    }
  })

  test('are not drawn where Roam has none', async () => {
    const on = roam({ ...off, available: false })
    await show(() => <RoamModelToolsSettings connection={on.connection} />)
    expect(text()).toBe('')
  })
})

describe('earlier conversations', () => {
  const WORKSPACE = 'wrk_personal'
  const base = `/v1/workspaces/${WORKSPACE}`
  /** The archive over HTTP answers, paged as the machine pages it. */
  function archive(messages: any[], channels = [channel('c1', messages.length)]) {
    const paths: string[] = []
    const client = {
      readLegacyArchive: async (workspaceId: string, path: string) => {
        expect(workspaceId).toBe(WORKSPACE)
        paths.push(path)
        const url = new URL(path.slice(base.length), 'http://127.0.0.1')
        const [, resource, id, child] = url.pathname.split('/')
        if (resource === 'messages') return answer(messages.find((each) => each.id === id))
        if (!id) return answer(channels)
        if (!child) return answer(channels.find((each) => each.id === id))
        const number = (key: string) => Number(url.searchParams.get(key))
        const limit = number('limit')
        const root = url.searchParams.get('threadRootMessageId')
        const held = messages.filter((each) =>
          root
            ? each.id === root || each.threadRootMessageId === root
            : each.channelId === id && !each.threadRootMessageId
        )
        const before = url.searchParams.has('beforeSequence')
          ? number('beforeSequence')
          : url.searchParams.has('tail')
            ? Infinity
            : undefined
        if (before !== undefined) {
          const found = held.filter((each) => each.sequence < before)
          return answer({ messages: found.slice(-limit), more: found.length > limit })
        }
        const found = held.filter((each) => each.sequence > number('afterSequence'))
        return answer({ messages: found.slice(0, limit), more: found.length > limit })
      },
    }
    return { paths, client, reader: createEarlierConversations(client, WORKSPACE) }
  }

  /** The list in the sidebar, and what it opened. */
  async function list(client: any) {
    const opened: unknown[] = []
    await show(() => (
      <EarlierConversationsList
        client={client}
        workspaceId={WORKSPACE}
        selected={undefined}
        onOpen={(item) => opened.push(item)}
      />
    ))
    return opened
  }

  test('are a section under the Roam sessions', () => {
    expect(ROAM_LIST_SECTIONS.find(({ id }) => id === 'earlier')?.title).toBe(
      'Earlier conversations'
    )
  })

  test('are listed newest first, and a click opens one by its own ID', async () => {
    const deleted = { ...channel('c4', 3), lifecycleState: 'archived' }
    const { client } = archive(
      [],
      [channel('c1', 2, at(1)), channel('c2', 5, at(9)), channel('c3', 0), deleted]
    )
    const opened = await list(client)
    // One that never held a message has nothing to read.
    expect(titles()).toEqual(['Chat c2', 'Chat c1'])
    document.querySelector<HTMLElement>('[data-conventional-nav-item]')!.click()
    expect(opened).toEqual([{ id: 'c2' }])
  })

  test('have the names they had before Roam: the agent, then its topic', async () => {
    const { client, reader } = archive(
      [message(1)],
      [
        { ...channel('c1', 1, at(3)), title: 'Direct conversation', agentName: 'Octy' },
        { ...channel('c2', 1, at(2)), title: 'Trip to the lake', agentName: 'Octy' },
        { ...channel('c3', 1, at(1)), kind: 'group', title: 'Launch' },
      ]
    )
    await list(client)
    expect(titles()).toEqual(['Octy', 'Octy · Trip to the lake', 'Launch'])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    expect(document.querySelector('h2')?.textContent).toBe('Octy')
  })

  test('can be searched, and a long list is drawn in parts', async () => {
    const { client } = archive(
      [],
      Array.from({ length: 30 }, (_, index) => channel(`c${index + 1}`, 1, at(index)))
    )
    await list(client)
    expect(titles()).toHaveLength(20)
    button('Show more')!.click()
    await settle()
    expect(titles()).toHaveLength(30)
    const search = document.querySelector('input')!
    search.value = 'chat c7'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(titles()).toEqual(['Chat c7'])
  })

  test('say when this computer has none', async () => {
    await list(archive([], []).client)
    expect(text()).toContain('None on this computer')
  })

  test('open from the sidebar at the message a link named', async () => {
    const { client } = archive([message(1), message(2)])
    await show(() => (
      <EarlierConversationPage
        client={client}
        workspaceId={WORKSPACE}
        item={{ id: 'c1', message: 'm2' }}
        onBack={() => {}}
      />
    ))
    expect(document.querySelector('[data-highlighted="true"]')?.textContent).toContain('Message 2')
  })

  test('open in order with the names they had, read only', async () => {
    const { reader } = archive([message(1), message(2), message(3, { deleted: true, text: null })])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    expect(ids()).toEqual(['m1', 'm2', 'm3'])
    expect(text()).toContain('Earlier · read only')
    expect(text()).toContain('Release helper')
    expect(text()).toContain('Message deleted')
    expect(document.querySelector('textarea, [contenteditable="true"]')).toBeNull()
    for (const label of ['Edit', 'Delete', 'Retry', 'Reply in thread'])
      expect(button(label)).toBeUndefined()
  })

  test('say so when nothing was written in one', async () => {
    const { reader } = archive([])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    expect(text()).toContain('Nothing was written in this conversation.')
  })

  test('load older pages without a gap or a repeat', async () => {
    const all = Array.from({ length: 120 }, (_, index) => message(index + 1))
    const { reader } = archive(all)
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    expect(ids()).toEqual(range(71, 120))
    button('Load earlier messages')?.click()
    await settle()
    expect(ids().slice(-100)).toEqual(range(21, 120))
  })

  test('open an old link at its message, with what came after still in reach', async () => {
    const all = Array.from({ length: 120 }, (_, index) => message(index + 1))
    const { reader } = archive(all)
    await show(() => <EarlierConversation archive={reader} conversationId="c1" messageId="m40" />)
    expect(ids()).toEqual(range(1, 90))
    expect(document.querySelector('[data-highlighted="true"]')?.textContent).toContain('Message 40')
    button('Load newer messages')!.click()
    await settle()
    expect(ids()).toEqual(range(1, 120))
    expect(button('Load newer messages')).toBeUndefined()
  })

  test('open an old link to a reply in its thread', async () => {
    const { reader } = archive([
      message(1, { replies: 1 }),
      message(2),
      message(3, { threadRootMessageId: 'm1', text: 'The reply' }),
    ])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" messageId="m3" />)
    expect(document.querySelector('aside')?.textContent).toContain('The reply')
  })

  test('keep the thread that is open when an older one could not be read', async () => {
    const { client } = archive([
      message(1, { replies: 1 }),
      message(2, { replies: 1 }),
      message(3, { threadRootMessageId: 'm2', text: 'The reply' }),
    ])
    const slow = Promise.withResolvers<never>()
    const reader = createEarlierConversations(
      {
        readLegacyArchive: (workspaceId, path) =>
          path.includes('threadRootMessageId=m1')
            ? slow.promise
            : client.readLegacyArchive(workspaceId, path),
      },
      WORKSPACE
    )
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    const open = [...document.querySelectorAll('button')].filter(
      (each) => each.textContent?.trim() === '1 reply'
    )
    open[0]!.click()
    await settle()
    open[1]!.click()
    await settle()
    slow.reject(new Error('gone'))
    await settle()
    expect(document.querySelector('aside')?.textContent).toContain('The reply')
    expect(recordedToasts.length).toBe(0)
  })

  test('add the next replies once, however often they are asked for', async () => {
    const { reader } = archive([
      message(1, { replies: 120 }),
      ...Array.from({ length: 120 }, (_, index) =>
        message(index + 2, { threadRootMessageId: 'm1', text: `Reply ${index + 1}.` })
      ),
    ])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    button('120 replies')!.focus()
    button('120 replies')!.click()
    await settle()
    const more = button('Load more replies')!
    more.click()
    more.click()
    await settle()
    const shown = document.querySelector('aside')!.textContent!
    expect(shown.split('Reply 120.')).toHaveLength(2)

    button('Close thread')!.focus()
    button('Close thread')!.click()
    await settle()
    expect(document.querySelector('aside')).toBeNull()
    expect(focused()).toBe(button('120 replies')!)
  })

  test('say that a message is sealed instead of showing it empty', async () => {
    const { reader } = archive([message(1, { text: null })])
    await show(() => <EarlierConversation archive={reader} conversationId="c1" />)
    expect(text()).toContain('Private content unavailable')
  })

  test('tell a conversation of another machine from one that could not be read', async () => {
    const { reader } = archive([])
    await show(() => <EarlierConversation archive={reader} conversationId="elsewhere" />)
    expect(text()).toContain('This conversation is not on this machine')
    await list({
      readLegacyArchive: async () => Response.json({ code: 'x' }, { status: 503 }),
    })
    expect(text()).toContain('Could not be read. Try again')
  })
})
