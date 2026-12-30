import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamAgentOps } from '../../src/roam/areas'
import type { RoamReturned } from '@adea-ai/types/roam/conversation'
import type { RoamMentionPart } from '@adea-ai/types/roam/mentions'
import type { RoamSpend } from '@adea-ai/types/roam/spend'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, Show } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { draftAfterSend, EMPTY_DRAFT, messageParts, returnedDraft, RoamComposer } =
  await import('../../src/roam/conversation-composer')
const {
  RoamSessionComposer,
  ROAM_SESSION_COMPOSER_RETAIN_LIMIT,
  forgetRoamSessionComposerForTests,
  roamSessionComposerStateCountForTests,
} = await import('../../src/roam/session-composer')
const { sessionCommands } = await import('../../src/roam/commands/session-commands')
const { RoamNewSession } = await import('../../src/roam/new-session')
const { browseRoamFolders, firstModel } = await import('../../src/roam/session-controls')
const { roamFailure, spendBlocked, spendWords } = await import('../../src/roam/session-words')
const { workspaceStore } = await import('@adea-ai/state')
const persistence = await import('../../src/workspace-persistence-storage')
const { fakeRoam, settle } = await import('./roam-fake')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  forgetRoamSessionComposerForTests()
  workspaceStore.replaceConventionalState({ drafts: {} })
  localStorage.clear()
  flush()
})
const owner = (id: string) => ({ kind: 'principal' as const, id })
/** The window ends and opens again: only what the browser keeps for the account is there. */
const restart = (as = 'me') => {
  const state = {
    ...persistence.emptyPersistedWorkspaceState(),
    drafts: { ...workspaceStore.snapshot().drafts },
  }
  persistence.createWorkspacePersistenceWriter(
    localStorage,
    owner('me'),
    crypto.randomUUID(),
    {}
  )(state)
  for (const dispose of mounted.splice(0)) dispose()
  const kept = persistence.readWorkspacePersistenceSnapshot(localStorage, owner(as)).state
  workspaceStore.replaceConventionalState({ drafts: kept.drafts })
  flush()
}
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const show = (view: () => unknown) => {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(view as never, root))
  return root
}
const button = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )
const field = (root: HTMLElement) =>
  root.querySelector<HTMLTextAreaElement>('textarea[data-slot="composer-input"]')!
const type = (root: HTMLElement, text: string) => {
  field(root).value = text
  field(root).dispatchEvent(new Event('input', { bubbles: true }))
  flush()
}

const mention = (label: string): RoamMentionPart => ({
  kind: 'mention',
  type: 'pi.mentions.party',
  subject: { kind: 'person', id: label },
  label,
})
const spend = (more: Partial<RoamSpend> = {}): RoamSpend => ({
  state: 'open',
  spentUsd: 0,
  capUsd: 50,
  unpricedTokens: 0,
  ...more,
})

describe('a draft and the message it becomes', () => {
  test('a picked name is a mention where it stands, and plain text once it was edited', () => {
    const [ada, adaL] = [mention('Ada'), mention('Ada Lee')]
    expect(messageParts({ text: 'ask @Ada Lee or @Ada now ', mentions: [ada, adaL] }, [])).toEqual([
      'ask ',
      adaL,
      ' or ',
      ada,
      ' now',
    ])
    expect(messageParts({ text: 'ask @Ad', mentions: [ada] }, [])).toEqual(['ask @Ad'])
  })

  test('files follow the words, and can be a message alone', () => {
    const [a, b] = [mention('a.md'), mention('b.md')]
    expect(messageParts({ text: '', mentions: [] }, [a, b])).toEqual([a, ' ', b])
    expect(messageParts({ text: 'read', mentions: [] }, [a])).toEqual(['read', '\n', a])
  })

  test('a message that came back stands before what was typed since', () => {
    const returned = {
      item: 1,
      text: 'first @Ada',
      mentions: [
        { type: 'pi.mentions.party', subject: { kind: 'person', id: 'Ada' }, label: 'Ada' },
      ],
    } as unknown as RoamReturned
    expect(returnedDraft({ text: 'second', mentions: [] }, returned)).toEqual({
      text: 'first @Ada\n\nsecond',
      mentions: [mention('Ada')],
    })
    expect(returnedDraft(EMPTY_DRAFT, returned).text).toBe('first @Ada')
  })

  test('a message that came back while another was sent stays without the sent words', () => {
    for (const [held, left] of [
      ['came back\n\nsent ', 'came back'],
      ['sent\n\n> quote\n\n', '> quote\n\n'],
      ['sent ', ''],
      ['sent and more', 'sent and more'],
    ] as const)
      expect(draftAfterSend({ text: held, mentions: [] }, 'sent ').text).toBe(left)
  })
})

test('the spend words promise no hard end', () => {
  // Without a cap there is no limit to name, only what was spent.
  expect(spendWords(spend({ spentUsd: 1.5, capUsd: 1_000_000 }))).toBe(
    '$1.50 spent on your own key.'
  )
  expect(spendWords(spend({ spentUsd: 1.5 }))).toBe(
    '$1.50 of $50.00 spent. Chats on your own key stop near this limit. They can go slightly over.'
  )
  expect(spendBlocked(spend())).toBeUndefined()
  expect(spendBlocked(spend({ state: 'counting' }))).toContain('You can send in a moment')
  expect(roamFailure(new RoamError('forbidden', 'spend_not_counted'), 'send')).toContain(
    'Only an owner of this Pi Roam gets a count.'
  )
  expect(spendBlocked(spend({ state: 'reached', spentUsd: 51 }))).toContain('Raise it in Settings')
})

test('the folder field reads every folder and says when one is not there', async () => {
  const { roam, made, live } = fakeRoam<RoamAgentOps>(
    {
      'sessions.folders': ({ folder }) => {
        if (folder === '/nope') throw new RoamError('invalid')
        return { folder: folder ?? '/home/me', folders: ['src'] }
      },
    },
    ({ input, handlers }) => {
      if (input.path !== '/home/me') return handlers.onEvent({ kind: 'failed', why: 'forbidden' })
      handlers.onEvent({ kind: 'reading' })
      handlers.onEvent({
        kind: 'read',
        total: 2,
        entries: [
          { name: 'src', kind: 'directory' },
          { name: 'more', kind: 'directory' },
        ],
      })
    }
  )
  const browse = browseRoamFolders(roam, 'm1')
  expect(await browse('~/')).toEqual({
    parentPath: '/home/me',
    entries: [
      { name: 'more', fullPath: '/home/me/more' },
      { name: 'src', fullPath: '/home/me/src' },
    ],
  })
  // Without the listing, what Roam found by name still shows.
  expect(await browse('~/src')).toEqual({
    parentPath: '/home/me/src',
    entries: [{ name: 'src', fullPath: '/home/me/src/src' }],
  })
  expect(made.at(-1)?.input).toEqual({ machine: 'm1', folder: '/home/me/src' })
  await expect(browse('/nope')).rejects.toThrow('There is no such folder on this machine.')
  expect(live('files.list')).toHaveLength(0)
})

const composer = (
  onSend: Parameters<typeof RoamComposer>[0]['onSend'],
  more: Partial<Parameters<typeof RoamComposer>[0]> = {}
) => {
  const [draft, setDraft] = createSignal(EMPTY_DRAFT)
  const { roam } = fakeRoam<RoamAgentOps>({})
  const root = show(() => (
    <RoamComposer
      roam={roam}
      conversationKey="s:1"
      draft={draft()}
      onDraftChange={setDraft}
      onSend={onSend}
      working={false}
      workspace={() => undefined}
      location={() => undefined}
      {...more}
    />
  ))
  return { root, draft }
}

/** The composer's width, in rem, from which context use is drawn. */
const roomAsked = (working: boolean) => {
  const usage = { model: { providerId: 'p', modelId: 'm' }, used: 16, total: 100 }
  const { root } = composer(async () => {}, { working, usage })
  const shown = root.querySelector('[data-usage-model]')!.closest('.hidden')!
  return Number(/@\[(\d+)rem\]/.exec(shown.className)![1])
}

describe('sending', () => {
  test('context use gives way to the buttons sooner while a run has its own', () => {
    expect(roomAsked(false)).toBeGreaterThanOrEqual(21)
    expect(roomAsked(true)).toBeGreaterThanOrEqual(27)
  })

  test('the same words keep their id until they are taken, so a retry cannot send twice', async () => {
    const ids: string[] = []
    let answer = false
    const { root, draft } = composer(async ({ requestId }) => {
      ids.push(requestId)
      if (!answer) throw new RoamError('unavailable')
    })
    type(root, 'hello')
    button(root, 'Send message')!.click()
    await until(() => ids.length === 1)
    await settle()
    expect(draft().text).toBe('hello')
    answer = true
    button(root, 'Send message')!.click()
    await until(() => draft().text === '')
    type(root, 'hello')
    button(root, 'Send message')!.click()
    await until(() => ids.length === 3)
    expect(ids[1]).toBe(ids[0]!)
    expect(ids[2]).not.toBe(ids[0]!)
  })

  test('a button that sent leaves the keyboard in the field, not on itself while it is off', async () => {
    for (const [name, working] of [
      ['Send message', false],
      ['Steer', true],
    ] as const) {
      const { root, draft } = composer(async () => {}, { working })
      type(root, 'hello')
      const send = button(root, name)!
      send.focus()
      const matches = send.matches.bind(send)
      // This page has no keyboard to tell apart from a pointer.
      send.matches = (selector: string) => selector === ':focus-visible' || matches(selector)
      send.click()
      await until(() => draft().text === '')
      await until(() => document.activeElement === field(root))
    }
  })

  test('steer and queue are offered during a run, and nothing is sent while blocked', async () => {
    const modes: string[] = []
    const { root } = composer(async ({ whenBusy }) => void modes.push(whenBusy), {
      working: true,
      onStop: async () => void modes.push('stop'),
    })
    type(root, 'left')
    button(root, 'Steer')!.click()
    await until(() => modes.length === 1)
    await settle()
    type(root, 'later')
    button(root, 'Queue')!.click()
    await until(() => modes.length === 2)
    button(root, 'Stop')!.click()
    await until(() => modes.length === 3)
    expect(modes).toEqual(['steer', 'followUp', 'stop'])

    const held = composer(async () => void modes.push('sent'), {
      working: true,
      blocked: 'No',
      onStop: async () => void modes.push('stop'),
    })
    type(held.root, 'x')
    button(held.root, 'Steer')!.click()
    button(held.root, 'Queue')!.click()
    // Stopping is never held back.
    button(held.root, 'Stop')!.click()
    await until(() => modes.length > 3)
    expect(modes.slice(3)).toEqual(['stop'])
  })
})

test('a quoted reply goes into the draft once, after what is there', async () => {
  const { roam } = fakeRoam<RoamAgentOps>({})
  const [quote, setQuote] = createSignal<{ text: string }>()
  const root = show(() => (
    <RoamSessionComposer
      roam={roam}
      target={{ session: 'quoting', conversation: '1' }}
      state={live()}
      agent={undefined}
      self="me"
      quote={quote()}
    />
  ))
  type(root, 'About this:')
  await settle()
  setQuote({ text: 'one\n\ntwo\n' })
  await until(() => field(root).value === 'About this:\n\n> one\n>\n> two\n\n')
  expect(document.activeElement).toBe(field(root))
  type(root, 'mine')
  await settle()
  expect(field(root).value).toBe('mine')
})

test('the search offers what the person may do in the open session, and nothing of a closed one', async () => {
  const { roam, made, live: open } = fakeRoam<RoamAgentOps>({ 'conversation.stop': () => ({}) })
  const [working, setWorking] = createSignal(true)
  const [shown, setShown] = createSignal(true)
  show(() => (
    <Show when={shown()}>
      <RoamSessionComposer
        roam={roam}
        target={{ session: 'offers', conversation: '1' }}
        state={{ ...live(), live: { ...live().live, working: working() } }}
        agent={undefined}
        self="me"
        title="Falcon"
      />
    </Show>
  ))
  const offered = () => sessionCommands('w').map(({ label, secondary }) => `${label} ${secondary}`)
  await until(() => open('commands.scope').length === 1)
  const scope = (may: string[]) =>
    open('commands.scope')[0]!.handlers.onEvent({ may, working: true })
  scope(['read'])
  await settle()
  expect(offered()).toEqual([])
  scope(['read', 'stop'])
  await until(() => offered().length === 1)
  expect(offered()).toEqual(['Stop the agent In Falcon'])
  sessionCommands('w')[0]!.run()
  await until(() => made.some(({ op }) => op === 'conversation.stop'))
  setWorking(false)
  await until(() => offered().length === 0)
  setWorking(true)
  await until(() => offered().length === 1)
  setShown(false)
  await until(() => offered().length === 0)
})

test('sending and stopping follow the person’s role in the session, as it is now', async () => {
  const { roam, made, live } = fakeRoam<RoamAgentOps>({ 'conversation.stop': () => ({}) })
  const root = show(() => (
    <RoamSessionComposer
      roam={roam}
      target={{ session: 's', conversation: '1' }}
      state={{
        status: 'live',
        entries: [],
        older: 'idle',
        live: { working: true, parts: [], tools: [], compactions: [] },
      }}
      agent={undefined}
      self="me"
    />
  ))
  const scope = (may: string[]) =>
    live('commands.scope')[0]!.handlers.onEvent({ may, working: true })
  await until(() => live('commands.scope').length === 1)
  scope(['read'])
  type(root, 'go')
  await until(() => root.innerHTML.includes('Your role in this session does not allow this.'))
  button(root, 'Steer')!.click()
  button(root, 'Queue')!.click()
  await settle()
  expect(button(root, 'Stop')).toBeUndefined()
  expect(made.some(({ op }) => op === 'conversation.send')).toBe(false)

  scope(['read', 'send', 'stop'])
  await until(() => button(root, 'Stop') !== undefined)
  expect(root.innerHTML).not.toContain('Your role in this session')
  const stop = button(root, 'Stop')!
  stop.focus()
  const matches = stop.matches.bind(stop)
  // This page has no keyboard to tell apart from a pointer.
  stop.matches = (selector: string) => selector === ':focus-visible' || matches(selector)
  stop.click()
  await until(() => made.some(({ op }) => op === 'conversation.stop'))
  // The button goes away with the run, so the keyboard goes back to the message.
  await until(() => document.activeElement === field(root))
})

test('what a stop took out of the queue comes back in the order it was written', async () => {
  // The answers come back in another order than they were asked for.
  const { roam, live: watched } = fakeRoam<RoamAgentOps>({
    'conversation.stop': () => ({}),
    'conversation.take': ({ item }) => settle(item * 10).then(() => ({ taken: true })),
  })
  const [returned, setReturned] = createSignal<RoamReturned[]>([])
  const root = show(() => (
    <RoamSessionComposer
      roam={roam}
      target={{ session: 'order', conversation: '1' }}
      state={{
        status: 'live',
        entries: [],
        older: 'idle',
        live: { working: true, parts: [], tools: [], compactions: [] },
        returned: returned(),
      }}
      agent={undefined}
      self="me"
    />
  ))
  await until(() => watched('commands.scope').length === 1)
  watched('commands.scope')[0]!.handlers.onEvent({ may: ['send', 'stop'], working: true })
  await until(() => button(root, 'Stop') !== undefined)
  type(root, 'typed since')
  button(root, 'Stop')!.click()
  await settle()
  setReturned([1, 2, 3].map((item) => ({ item, text: `message ${item}`, mentions: [] })))
  await until(() => field(root).value.includes('message 1'))
  await settle(50)
  expect(field(root).value).toBe('message 1\n\nmessage 2\n\nmessage 3\n\ntyped since')
})

test('a message put back in the field takes the keyboard there', async () => {
  const [returned, setReturned] = createSignal<RoamReturned[]>([
    { item: 1, text: 'one', mentions: [] },
    { item: 2, text: 'two', mentions: [] },
  ])
  const { roam } = fakeRoam<RoamAgentOps>({
    'conversation.take': ({ item }) => {
      setReturned((all) => all.filter((each) => each.item !== item))
      return { taken: true }
    },
  })
  const root = show(() => (
    <RoamSessionComposer
      roam={roam}
      target={{ session: 'back', conversation: '1' }}
      state={{ ...live(), returned: returned() }}
      agent={undefined}
      self="me"
    />
  ))
  await until(() => button(root, 'Edit two') !== undefined)
  button(root, 'Edit two')!.focus()
  button(root, 'Edit two')!.click()
  await until(() => field(root).value === 'two')
  await until(() => document.activeElement === field(root))
  expect(button(root, 'Edit one')).toBeDefined()
})

const live = () => ({
  status: 'live' as const,
  entries: [],
  older: 'idle' as const,
  live: { working: false, parts: [], tools: [], compactions: [] },
})
const agentIn = (session: string) => ({
  session,
  main: '1',
  subagents: [],
  archivedSubagents: [],
  location: { machine: 'm1', folder: '/w' },
  may: { configure: true, archive: true },
})

const inSession = (
  calls: Record<string, (input: any) => unknown>,
  first = 'a',
  returned?: RoamReturned[]
) => {
  const fake = fakeRoam<RoamAgentOps>(calls, ({ op, handlers }) => {
    if (op === 'commands.scope') handlers.onEvent({ may: ['read', 'send', 'stop'], working: false })
    if (op === 'spend.watch') handlers.onEvent(spend())
  })
  const [session, setSession] = createSignal(first)
  const [quote, setQuote] = createSignal<{ text: string }>()
  const root = show(() => (
    <RoamSessionComposer
      roam={fake.roam}
      target={{ session: session(), conversation: '1' }}
      state={{ ...live(), ...(returned ? { returned } : {}) }}
      agent={agentIn(session()) as never}
      self="me"
      quote={quote()}
    />
  ))
  const go = async (to: string) => {
    setSession(to)
    await settle()
  }
  return { ...fake, root, go, setQuote }
}

const addFile = async (root: HTMLElement) => {
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'private.md')] })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await until(() => root.innerHTML.includes('private.md'))
}

describe('going from one conversation to another', () => {
  test('a message taken after the person left is no longer a draft', async () => {
    let take!: () => void
    const view = inSession({
      'conversation.send': () => new Promise((done) => (take = () => done({}))),
    })
    await settle()
    type(view.root, 'sent once')
    button(view.root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'))
    await view.go('b')
    expect(field(view.root).value).toBe('')
    take()
    await settle()
    await view.go('a')
    expect(field(view.root).value).toBe('')
  })

  test('a send without an answer keeps its id when the person comes back to it', async () => {
    const ids: string[] = []
    const view = inSession({
      'conversation.send': ({ requestId }) => {
        ids.push(requestId)
        if (ids.length === 1) throw new RoamError('unavailable')
        return {}
      },
    })
    await settle()
    type(view.root, 'maybe sent')
    button(view.root, 'Send message')!.click()
    await until(() => ids.length === 1)
    await settle()
    await view.go('b')
    await view.go('a')
    expect(field(view.root).value).toBe('maybe sent')
    button(view.root, 'Send message')!.click()
    await until(() => ids.length === 2)
    expect(ids[1]).toBe(ids[0]!)
  })

  test('what was typed is there after a restart, and only for the account that typed it', async () => {
    const view = inSession({})
    await settle()
    type(view.root, 'half a thought')
    await view.go('b')
    type(view.root, 'another')
    restart()
    const back = inSession({})
    await settle()
    expect(field(back.root).value).toBe('half a thought')
    await back.go('b')
    expect(field(back.root).value).toBe('another')
    restart('someone else')
    expect(field(inSession({}).root).value).toBe('')
  })

  test('a picked name and a send without an answer are the same after a restart', async () => {
    const sent: any[] = []
    const calls = {
      'conversation.send': (input: any) => {
        sent.push(input)
        if (sent.length === 1) throw new RoamError('unavailable')
        return {}
      },
    }
    workspaceStore.getState().setDraft('roam:a:1', 'ask @Ada')
    workspaceStore
      .getState()
      .setDraft('roam-beside:roam:a:1', JSON.stringify({ mentions: [mention('Ada')] }))
    flush()
    const view = inSession(calls)
    await settle()
    button(view.root, 'Send message')!.click()
    await until(() => sent.length === 1)
    await settle()
    restart()
    const back = inSession(calls)
    await settle()
    button(back.root, 'Send message')!.click()
    await until(() => sent.length === 2)
    expect(sent[1].parts).toEqual(['ask ', mention('Ada')])
    expect(sent[1].requestId).toBe(sent[0].requestId)
    await until(() => field(back.root).value === '')
    expect(Object.values(workspaceStore.snapshot().drafts).join('')).toBe('')
  })

  test('words typed again after the field was emptied are a new message, not one Roam already has', async () => {
    const sent: any[] = []
    const { root } = inSession({
      'conversation.send': (input) => {
        sent.push(input)
        if (sent.length === 1) throw new RoamError('unavailable')
        return {}
      },
    })
    await settle()
    type(root, 'continue')
    button(root, 'Send message')!.click()
    await until(() => sent.length === 1)
    await settle()
    // It is in the transcript, so the person takes it out of the field. Later the same is said again.
    type(root, '')
    type(root, 'continue')
    button(root, 'Send message')!.click()
    await until(() => sent.length === 2)
    expect(sent[1].requestId).not.toBe(sent[0].requestId)
  })

  test('empty conversation state is released while staged files survive more switches than the bound', async () => {
    const { roam } = fakeRoam<RoamAgentOps>({
      'files.attach': () => {
        throw new RoamError('unavailable')
      },
    })
    const [session, setSession] = createSignal('kept-0')
    const [shown, setShown] = createSignal(true)
    const root = show(() => (
      <Show when={shown()}>
        <RoamSessionComposer
          roam={roam}
          target={{ session: session(), conversation: '1' }}
          state={live()}
          agent={agentIn(session()) as never}
          self="me"
        />
      </Show>
    ))
    const go = async (to: string) => {
      setSession(to)
      await settle()
    }
    await settle()
    for (let i = 1; i <= ROAM_SESSION_COMPOSER_RETAIN_LIMIT + 4; i += 1) await go(`empty-${i}`)
    // Empty conversations leave no state entries behind.
    expect(roamSessionComposerStateCountForTests()).toBe(1)
    setShown(false)
    await settle()
    expect(roamSessionComposerStateCountForTests()).toBe(0)
    setShown(true)
    await settle()

    const attach = async (i: number) => {
      const input = root.querySelector<HTMLInputElement>('input[type="file"]')!
      const file = new File(['x'], `kept-${i}.txt`)
      Object.defineProperty(input, 'files', { value: [file] })
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await until(() => root.innerHTML.includes(`kept-${i}.txt`))
    }
    const count = ROAM_SESSION_COMPOSER_RETAIN_LIMIT + 4
    const states: string[] = []
    for (let i = 0; i < count; i += 1) {
      await go(`with-files-${i}`)
      states.push(`with-files-${i}`)
      await attach(i)
    }
    // Staged files are user data: every conversation keeps them across >limit switches.
    expect(roamSessionComposerStateCountForTests()).toBe(count)
    for (let i = 0; i < count; i += 1) {
      await go(`with-files-${i}`)
      expect(root.innerHTML).toContain(`kept-${i}.txt`)
    }
    // An empty conversation after the staged ones still adds no retained entry.
    await go('empty-after')
    expect(roamSessionComposerStateCountForTests()).toBe(count + 1)
    await go(`with-files-${count - 1}`)
    await go('empty-after-2')
    // The earlier idle empty entry is released; the current empty entry plus all staged ones remain.
    expect(roamSessionComposerStateCountForTests()).toBe(count + 1)
    setShown(false)
    await settle()
    // Unmounted fields with staged files keep their staged files; the idle entry releases.
    expect(roamSessionComposerStateCountForTests()).toBe(count)
  })

  test('files added in one conversation wait there and do not go with a message in another', async () => {
    const view = inSession({
      'files.attach': () => new Promise(() => {}),
      'conversation.send': () => ({}),
    })
    await settle()
    await addFile(view.root)
    await view.go('b')
    expect(view.root.innerHTML).not.toContain('private.md')
    await view.go('a')
    expect(view.root.innerHTML).toContain('private.md')
    expect(view.root.textContent).toContain('Not finished')
    button(view.root, 'Remove private.md')!.click()
    await settle()
    expect(view.root.innerHTML).not.toContain('private.md')
    await view.go('b')
    await view.go('a')
    expect(view.root.innerHTML).not.toContain('private.md')
  })

  test('files dropped on the field are added, and other drops are left alone', async () => {
    const view = inSession({})
    // What is added stays with its conversation, so this one is no other test's.
    await view.go('dropped')
    const drag = (kind: string, files: File[]) => {
      const event = new Event(kind, { bubbles: true, cancelable: true })
      Object.assign(event, { dataTransfer: { files, types: files.length ? ['Files'] : ['text'] } })
      field(view.root).dispatchEvent(event)
      return event.defaultPrevented
    }
    const files = [new File(['x'], 'dropped.md')]
    expect([drag('dragover', files), drag('drop', files)]).toEqual([true, true])
    await until(() => view.root.innerHTML.includes('dropped.md'))
    expect([drag('dragover', []), drag('drop', [])]).toEqual([false, false])
  })

  test('a message still on its way holds the field, and its files come back to it', async () => {
    const answers: ((taken: boolean) => void)[] = []
    const view = inSession({
      'files.attach': () => ({ upload: 'u', path: '/up/private.md', chunk: 1000 }),
      'files.uploadChunk': () => ({ sent: 1 }),
      'files.uploadFinish': () => ({ kind: 'saved', path: '/up/private.md', size: 1 }),
      'conversation.send': () =>
        new Promise((done, fail) =>
          answers.push((taken) => (taken ? done({}) : fail(new RoamError('unavailable'))))
        ),
    })
    await settle()
    type(view.root, 'read this')
    await addFile(view.root)
    button(view.root, 'Send message')!.click()
    await until(() => answers.length === 1, 'a send that waits')
    await view.go('b')
    await view.go('a')
    // The words are there, their file is not: sent now, it would be another message.
    button(view.root, 'Send message')!.click()
    await settle()
    expect(answers).toHaveLength(1)
    // Going once more does not lose it either.
    await view.go('b')
    await view.go('a')
    answers[0]!(false)
    await until(() => view.root.innerHTML.includes('private.md'), 'the file again')
    button(view.root, 'Send message')!.click()
    await until(() => answers.length === 2, 'the same message again')
    const [first, second] = view.made
      .filter(({ op }) => op === 'conversation.send')
      .map(({ input }) => input as any)
    expect(second.requestId).toBe(first.requestId)
    expect(second.parts).toEqual(first.parts)
    answers[1]!(true)
    await until(() => field(view.root).value === '', 'an empty field')
    expect(view.root.innerHTML).not.toContain('private.md')
  })

  test('a quote that comes while a message is on its way is all that is left of the draft', async () => {
    let take!: () => void
    const view = inSession({
      'conversation.send': () => new Promise((done) => (take = () => done({}))),
    })
    await settle()
    type(view.root, 'sent once')
    button(view.root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'), 'a message')
    view.setQuote({ text: 'a reply' })
    await settle()
    take()
    await settle()
    expect(field(view.root).value).toBe('> a reply\n\n')
    type(view.root, '')
  })

  test('back before the answer, a taken message is gone and the next one can go', async () => {
    let take!: () => void
    const view = inSession({
      'conversation.send': () => new Promise((done) => (take = () => done({}))),
    })
    const sent = () => view.made.filter(({ op }) => op === 'conversation.send')
    await settle()
    type(view.root, 'sent once')
    button(view.root, 'Send message')!.click()
    await until(() => sent().length === 1, 'the first message')
    await view.go('b')
    await view.go('a')
    take()
    await settle()
    expect(field(view.root).value).toBe('')
    type(view.root, 'the next one')
    button(view.root, 'Send message')!.click()
    await until(() => sent().length === 2, 'the next message')
    expect((sent()[1]!.input as any).parts).toEqual(['the next one'])
    take()
    await settle()
  })

  test('a file comes back only when its message was not taken', async () => {
    const answers: ((taken: boolean) => void)[] = []
    const view = inSession({
      'files.attach': () => ({ upload: 'u', path: '/up/private.md', chunk: 1000 }),
      'files.uploadChunk': () => ({ sent: 1 }),
      'files.uploadFinish': () => ({ kind: 'saved', path: '/up/private.md', size: 1 }),
      'conversation.send': () =>
        new Promise((done, fail) =>
          answers.push((taken) => (taken ? done({}) : fail(new RoamError('unavailable'))))
        ),
    })
    await settle()
    for (const taken of [false, true]) {
      if (!taken) await addFile(view.root)
      button(view.root, 'Send message')!.click()
      await until(() => answers.length === (taken ? 2 : 1), 'a send that waits')
      await view.go('b')
      answers.at(-1)!(taken)
      await settle()
      await view.go('a')
      expect(view.root.innerHTML.includes('private.md')).toBe(!taken)
    }
    const sent = view.made.filter(({ op }) => op === 'conversation.send')
    expect((sent[1]!.input as any).requestId).toBe((sent[0]!.input as any).requestId)
  })

  test('a message taken back without an answer is in the draft, once', async () => {
    let tries = 0
    const back = { item: 1, text: 'came back', mentions: [] } as unknown as RoamReturned
    const view = inSession(
      {
        'conversation.take': () => {
          tries += 1
          if (tries === 1) throw new RoamError('unavailable')
          return { taken: true }
        },
      },
      'back',
      [back]
    )
    await settle()
    for (const count of [1, 2]) {
      button(view.root, 'Edit came back')!.click()
      await until(() => tries === count)
      await settle()
      expect(field(view.root).value).toBe('came back')
    }
  })
})

const setup = (model: unknown, providers: unknown[] = []) => ({ ready: true, model, providers })
const ops = (made: { op: string }[]) =>
  made.map(({ op }) => op).filter((op) => !/models|machines/.test(op))

describe('a new session', () => {
  const models = {
    complete: true,
    providers: [
      { id: 'off', name: 'Off', available: false, models: [{ id: 'x', name: 'X' }] },
      { id: 'p', name: 'P', available: true, models: [{ id: 'm', name: 'M', reasoning: true }] },
    ],
  }
  const machines = {
    machines: [{ id: 'm1', name: 'This', access: 'use', agentsWork: true, ready: true }],
  }
  const start = (
    over: Record<string, (input: any) => unknown> = {},
    ended?: InstanceType<typeof RoamError>,
    onSetup: (send: (event: any) => void) => void = (send) => send(setup(null))
  ) => {
    const opened: unknown[] = []
    const fake = fakeRoam<RoamAgentOps>(
      {
        'sessions.models': () => models,
        'sessions.machines': () => machines,
        'sessions.create': () => ({ session: 's', conversation: '1' }),
        'sessions.remove': () => ({}),
        'conversation.send': () => ({}),
        ...over,
      },
      ({ op, handlers }) => {
        if (op === 'files.list') handlers.onEvent({ kind: 'failed', why: 'forbidden' })
        if (op === 'setup.status') onSetup((event) => handlers.onEvent(event))
        if (op !== 'spend.watch') return
        if (ended) handlers.onEnd?.(ended)
        else handlers.onEvent(spend())
      }
    )
    const enter = () =>
      show(() => (
        <RoamNewSession roam={fake.roam} workspaceId="home" onMade={(made) => opened.push(made)} />
      ))
    return { ...fake, root: enter(), enter, opened, leave: () => mounted.pop()!() }
  }
  test('it opens ready to type in', async () => {
    const view = start()
    await until(() => document.activeElement === field(view.root), 'the field to have focus')
  })

  test('while Pi Roam is not there yet it says so, and nothing can be sent until it is', async () => {
    const view = start()
    view.leave()
    let status: object = {
      on: true,
      state: 'installing',
      phase: 'downloading',
      receivedBytes: 20_000_000,
      totalBytes: 110_000_000,
    }
    const root = show(() => (
      <RoamNewSession
        roam={view.roam}
        workspaceId="home"
        computer={async () => status as never}
        onMade={() => {}}
      />
    ))
    type(root, 'half a thought')
    await until(
      () => root.textContent?.includes('Pi Roam is being installed. 20 of 110 MB') === true,
      'the download'
    )
    button(root, 'Send message')?.click()
    await settle()
    expect(view.made.filter(({ op }) => op === 'sessions.create')).toEqual([])
    status = { on: true, state: 'failed', code: 'offline' }
    await until(() => root.textContent?.includes('Connect to the internet') === true, 'why', 5_000)
    expect(root.querySelector('a[href="#settings/machines"]')).not.toBeNull()
    status = { on: true, state: 'ready' }
    await until(() => !root.textContent?.includes('Pi Roam isn’t running'), 'ready', 5_000)
    expect(field(root).value).toBe('half a thought')
  })

  test('what was typed is there again after a look at another conversation, until it is sent', async () => {
    const view = start()
    await settle()
    type(view.root, 'half a thought')
    view.leave()
    const again = view.enter()
    await settle()
    expect(field(again).value).toBe('half a thought')
    button(again, 'Send message')!.click()
    await until(() => view.opened.length === 1)
    view.leave()
    expect(field(view.enter()).value).toBe('')
  })

  test('what was typed is there after a restart, in its own workspace', async () => {
    const view = start()
    await settle()
    type(view.root, 'half a thought')
    restart()
    expect(field(view.enter()).value).toBe('half a thought')
    view.leave()
    const other = show(() => (
      <RoamNewSession roam={view.roam} workspaceId="other" onMade={() => {}} />
    ))
    expect(field(other).value).toBe('')
  })

  test('a message that opened its conversation, or was taken after a look elsewhere, is no draft', async () => {
    const view = start()
    view.leave()
    const enter = (onMade: () => void) =>
      show(() => <RoamNewSession roam={view.roam} workspaceId="home" onMade={onMade} />)
    let opened = 0
    // As in the app: the conversation takes the place of this page at once.
    const root = enter(() => {
      opened += 1
      view.leave()
    })
    await settle()
    type(root, 'only once')
    button(root, 'Send message')!.click()
    await until(() => opened === 1)
    const again = enter(() => {})
    expect(field(again).value).toBe('')

    await settle()
    type(again, 'on its way')
    button(again, 'Send message')!.click()
    view.leave()
    const back = enter(() => {})
    await until(() => field(back).value === '', 'the sent words to leave the field')
  })

  test('text it is opened with comes after what was typed, once', async () => {
    const view = start()
    await settle()
    type(view.root, 'half a thought')
    const [from, setFrom] = createSignal<{ text?: string }>({})
    view.leave()
    const enter = () =>
      show(() => (
        <RoamNewSession roam={view.roam} workspaceId="home" start={from()} onMade={() => {}} />
      ))
    const root = enter()
    setFrom({ text: 'and a prompt' })
    await settle()
    expect(field(root).value).toBe('half a thought\n\nand a prompt')
    view.leave()
    const again = enter()
    await settle()
    expect(field(again).value).toBe('half a thought\n\nand a prompt')
  })

  test('at the spend cap it says so instead of asking for a model, and reads them again after', async () => {
    let offered: unknown = { complete: true, providers: [] }
    const view = start({ 'sessions.models': () => offered })
    await settle()
    const tell = async (change: Partial<RoamSpend>) => {
      for (const { handlers } of view.live('spend.watch')) handlers.onEvent(spend(change))
      await settle()
    }
    expect(view.root.innerHTML).toContain('Add a provider first')
    await tell({ state: 'reached', spentUsd: 51 })
    expect(view.root.innerHTML).toContain('$51.00 of the $50.00')
    expect(view.root.innerHTML).not.toContain('Add a provider first')
    expect(view.root.textContent).not.toContain('No models available')
    expect(button(view.root, 'Model: Spend cap reached')).toBeDefined()
    offered = models
    await tell({ state: 'counting', capUsd: 100 })
    await tell({ state: 'open', capUsd: 100 })
    await until(() => button(view.root, 'Model: M') !== undefined)
    expect(view.root.innerHTML).not.toContain('Spend cap reached')
  })

  test('it starts with the default model, not the first one, and with another one only when picked', async () => {
    const two = structuredClone(models)
    two.providers[1]!.models.push({ id: 'small', name: 'Small', reasoning: false })
    const usual = { provider: 'p', model: 'small', thinking: 'off', offered: true }
    let tell: ((event: unknown) => void) | undefined
    const view = start({ 'sessions.models': () => two }, undefined, (send) => {
      tell = send
    })
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await settle()
    // Not known yet: nothing may start with a guess.
    expect(ops(view.made)).toEqual([])
    tell!(setup(usual))
    await until(() => view.opened.length === 1)
    expect(view.made.find(({ op }) => op === 'sessions.create')?.input).toMatchObject({
      model: { provider: 'p', model: 'small', thinking: 'off' },
    })
    view.leave()

    const gone = start({ 'sessions.models': () => two }, undefined, (send) =>
      send(setup({ ...usual, offered: false }))
    )
    await until(() => button(gone.root, 'Model: M') !== undefined)
  })

  test('where the workspace pays, it starts with that model, and says who pays beside each', async () => {
    const mixed = structuredClone(models) as { providers: Record<string, unknown>[] }
    const work = [{ id: 'standard', name: 'Workspace', reasoning: false }]
    mixed.providers.push({
      id: 'w',
      name: 'adea-workspace',
      paidBy: 'workspace',
      available: true,
      models: work,
    })
    const usual = { provider: 'p', model: 'm', thinking: 'off', offered: true }
    const view = start({ 'sessions.models': () => mixed }, undefined, (send) =>
      send({ ...setup(usual), workspacePays: true })
    )
    await until(() => button(view.root, 'Model: Workspace') !== undefined)
    // The person's own cap says nothing about what the workspace pays for.
    for (const { handlers } of view.live('spend.watch'))
      handlers.onEvent(spend({ state: 'reached', spentUsd: 51 }))
    await settle()
    expect(view.root.innerHTML).not.toContain('$51.00 of the $50.00')
    button(view.root, 'Model: Workspace')!.click()
    await until(() => document.body.textContent!.includes('Paid by the workspace'))
    expect(document.body.textContent).toContain('P, paid by you')
    expect(document.body.textContent).not.toContain('adea-workspace')
    expect(firstModel(mixed as never)).toEqual({
      provider: 'w',
      model: 'standard',
      thinking: 'off',
    })
  })

  test('without a provider it leads to the provider settings, and has the models once one is connected', async () => {
    let offered: unknown = { complete: true, providers: [] }
    const view = start({ 'sessions.models': () => offered })
    await settle()
    const link = () =>
      [...view.root.querySelectorAll('a')].find((each) => each.textContent === 'Connect a provider')
    expect(link()?.getAttribute('href')).toBe('#settings/machine-providers')
    const tell = async (set: boolean) => {
      for (const { handlers } of view.live('setup.status'))
        handlers.onEvent(setup(null, set ? [{ provider: 'p', name: 'P' }] : []))
      await settle()
    }
    await tell(false)
    expect(link()).toBeDefined()
    offered = models
    await tell(true)
    await until(() => button(view.root, 'Model: M') !== undefined)
    expect(link()).toBeUndefined()
  })

  test('the first usable model is chosen', () => {
    expect(firstModel(models as never)).toEqual({ provider: 'p', model: 'm', thinking: 'medium' })
  })

  test('is made with its first message, once, and leaves nothing when nothing was sent', async () => {
    const unused = start()
    await settle()
    unused.leave()
    await settle()
    expect(ops(unused.made)).toEqual([])

    const used = start()
    await until(() => used.made.some(({ op }) => op === 'sessions.machines'))
    await settle()
    type(used.root, 'go')
    button(used.root, 'Send message')!.click()
    await until(() => used.opened.length === 1)
    used.leave()
    await settle()
    expect(ops(used.made)).toEqual(['sessions.create', 'conversation.send'])
    expect(used.made.find(({ op }) => op === 'sessions.create')?.input).toEqual({
      model: { provider: 'p', model: 'm', thinking: 'medium' },
      location: { kind: 'scratch', machine: 'm1' },
    })
  })

  test('a send without an answer keeps the session, and sending again uses it', async () => {
    let round = 0
    const view = start({
      'conversation.send': () => {
        round += 1
        if (round === 1) throw new RoamError('unavailable')
        return {}
      },
    })
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await until(() => round === 1)
    await settle()
    button(view.root, 'Send message')!.click()
    await until(() => view.opened.length === 1)
    const sent = view.made.filter(({ op }) => op === 'conversation.send').map(({ input }) => input)
    expect(sent[1].requestId).toBe(sent[0].requestId)
    view.leave()
    await settle()
    expect(ops(view.made)).toEqual(['sessions.create', 'conversation.send', 'conversation.send'])
  })

  test('a first message taken after the person left does not take them back to it', async () => {
    let take!: () => void
    const view = start({
      'conversation.send': () => new Promise((done) => (take = () => done({}))),
    })
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'))
    view.leave()
    take()
    await settle()
    expect(view.opened).toEqual([])
    expect(ops(view.made)).toEqual(['sessions.create', 'conversation.send'])
  })

  test('back at the page before the first message was answered, it is not sent in a second chat', async () => {
    const answers: ((taken: boolean) => void)[] = []
    let sessions = 0
    const view = start({
      'sessions.create': () => ({ session: `s${(sessions += 1)}`, conversation: '1' }),
      'conversation.send': () =>
        new Promise((done, fail) =>
          answers.push((taken) => (taken ? done({}) : fail(new RoamError('unavailable'))))
        ),
    })
    const sent = () =>
      view.made.filter(({ op }) => op === 'conversation.send').map(({ input }) => input as any)
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await until(() => answers.length === 1, 'the first message')
    view.leave()
    const back = view.enter()
    await settle()
    expect(field(back).value).toBe('go')
    button(back, 'Send message')!.click()
    await settle()
    expect(answers).toHaveLength(1)
    // Roam may have it, so the same words go to the same chat under the same id.
    answers[0]!(false)
    await settle()
    view.leave()
    const again = view.enter()
    await settle()
    button(again, 'Send message')!.click()
    await until(() => answers.length === 2, 'the same message again')
    expect(sent()[1]).toEqual(sent()[0])
    answers[1]!(true)
    await until(() => view.opened.length === 1, 'the chat')
    expect(view.opened).toEqual([{ session: 's1', conversation: '1' }])
    view.leave()
    // The next one is another chat.
    const next = view.enter()
    await settle()
    expect(field(next).value).toBe('')
    type(next, 'more')
    button(next, 'Send message')!.click()
    await until(() => answers.length === 3, 'the next message')
    expect(sent()[2].session).toBe('s2')
    answers[2]!(true)
    await settle()
    expect(ops(view.made)).not.toContain('sessions.remove')
  })

  test('other words after a first message without an answer start another chat', async () => {
    let sessions = 0
    const view = start({
      'sessions.create': () => ({ session: `s${(sessions += 1)}`, conversation: '1' }),
      'conversation.send': ({ session }) => {
        if (session === 's1') throw new RoamError('unavailable')
        return {}
      },
    })
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'), 'a message')
    await settle()
    view.leave()
    const back = view.enter()
    await settle()
    type(back, 'something else')
    button(back, 'Send message')!.click()
    await until(() => view.opened.length === 1, 'the other chat')
    expect(view.opened).toEqual([{ session: 's2', conversation: '1' }])
  })

  test('after a restart a first message without an answer goes to the same chat, and others do not', async () => {
    let sessions = 0
    let answer = false
    const view = start(
      {
        'sessions.create': () => ({ session: `s${(sessions += 1)}`, conversation: '1' }),
        'conversation.send': () => {
          if (!answer) throw new RoamError('unavailable')
          return {}
        },
      },
      undefined,
      (send) => send(setup({ provider: 'p', model: sessions ? 'other' : 'm', thinking: 'off' }))
    )
    // A window that starts has a connection of its own.
    const enter = () =>
      show(() => (
        <RoamNewSession
          roam={{ ...view.roam }}
          workspaceId="home"
          onMade={(made) => view.opened.push(made)}
        />
      ))
    const sent = () =>
      view.made.filter(({ op }) => op === 'conversation.send').map(({ input }) => input as any)
    const press = async (root: HTMLElement, count: number) => {
      button(root, 'Send message')!.click()
      await until(() => sent().length === count, `message ${count}`)
      await settle()
    }
    await settle()
    type(view.root, 'go')
    await press(view.root, 1)
    restart()
    const back = enter()
    await settle()
    expect(field(back).value).toBe('go')
    await press(back, 2)
    expect(sent()[1]).toEqual(sent()[0])
    expect(sessions).toBe(1)
    // Changed before the next restart: another message, in a chat of its own.
    type(back, 'go now')
    restart()
    answer = true
    const other = enter()
    await settle()
    await press(other, 3)
    expect(sent()[2].session).toBe('s2')
    expect(sent()[2].requestId).not.toBe(sent()[0].requestId)
    expect(view.opened).toEqual([{ session: 's2', conversation: '1' }])
    // Taken: nothing of it is left for the next start.
    expect(Object.values(workspaceStore.snapshot().drafts).join('')).toBe('')
    expect(ops(view.made)).not.toContain('sessions.remove')
  })

  test('text that comes while the first message is all that is left of the draft', async () => {
    let take!: () => void
    const view = start({
      'conversation.send': () => new Promise((done) => (take = () => done({}))),
    })
    view.leave()
    const [from, setFrom] = createSignal<{ text?: string }>({})
    const root = show(() => <RoamNewSession roam={view.roam} start={from()} onMade={() => {}} />)
    await settle()
    type(root, 'go ')
    button(root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'), 'a message')
    setFrom({ text: 'and a prompt' })
    await settle()
    take()
    await settle()
    expect(field(root).value).toBe('and a prompt')
  })

  test('a folder Roam did not move to holds the first message back until it did', async () => {
    let moves = 0
    const view = start({
      'sessions.folders': ({ folder }) => ({ folder: folder ?? '/home/me', folders: [] }),
      'sessions.moveLocation': () => {
        moves += 1
        if (moves < 3) throw new RoamError('busy')
        return {}
      },
      'conversation.send': () => {
        if (moves === 0) throw new RoamError('busy')
        return {}
      },
    })
    await settle()
    type(view.root, 'go')
    button(view.root, 'Send message')!.click()
    await until(() => view.made.some(({ op }) => op === 'conversation.send'))
    await settle()
    view.root.querySelector<HTMLButtonElement>('button[aria-label^="Folder"]')!.click()
    await settle()
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) =>
      each.textContent?.includes('Choose a folder')
    )!
    for (const press of ['pointerdown', 'pointerup'])
      item.dispatchEvent(
        new PointerEvent(press, { bubbles: true, pointerType: 'mouse', button: 0 })
      )
    item.click()
    await until(() => document.querySelector('[role="dialog"] input') !== null, 'the folder field')
    const path = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
    path.value = '/work'
    path.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    button(document.body, 'Use this folder')!.click()
    await until(() => moves === 1, 'one move')
    const sent = () => view.made.filter(({ op }) => op === 'conversation.send').length
    button(view.root, 'Send message')!.click()
    await until(() => moves === 2)
    await settle()
    expect(sent()).toBe(1)
    button(view.root, 'Send message')!.click()
    await until(() => view.opened.length === 1)
    expect([moves, sent()]).toEqual([3, 2])
  })

  test('a chat its workspace pays for cannot start here, and says so', async () => {
    const view = start({}, new RoamError('forbidden', 'workspace_spend_unavailable'))
    await settle()
    type(view.root, 'go')
    expect(
      button(view.root, 'Send message')!.getAttribute('title') ?? view.root.innerHTML
    ).toContain('This workspace pays for its chats')
    button(view.root, 'Send message')!.click()
    await settle()
    expect(ops(view.made)).toEqual([])
  })
})
