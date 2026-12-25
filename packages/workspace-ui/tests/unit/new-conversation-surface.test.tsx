import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
delegateEvents(['click'])
const { NewConversationSurface } = await import('../../src/new-conversation')
const { until } = await import('./until')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = (id: string, name: string, lead = false) =>
  ({ id, name, lifecycleState: 'active', isWorkspaceLead: lead }) as unknown as AgentSummary
const agents = [agent('octy', 'Octy', true), agent('bob', 'Bob'), agent('carol', 'Carol')]

/** Picks a menu item the way a mouse does: press, release, then the click the release makes. */
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}
const carol = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) =>
    item.textContent?.includes('Carol')
  )
const talkingTo = () => document.querySelector('textarea')?.getAttribute('placeholder')

test('starting again with the same Agent replaces a pick made in the composer', async () => {
  // Every other read stays unanswered: only who the conversation is with matters here.
  const client = new Proxy(
    { hasLocalAgent: () => false },
    { get: (target, key) => Reflect.get(target, key) ?? (() => new Promise(() => undefined)) }
  ) as unknown as AgentHqApiClient
  const [start, setStart] = createSignal<{ agentId?: string }>({ agentId: 'bob' })
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <NewConversationSurface
          agents={agents}
          artifacts={[]}
          client={client}
          draft=""
          onDraftChange={() => undefined}
          onStart={async () => undefined}
          projects={[]}
          start={start()}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => talkingTo() === 'Message Bob…', 'the Agent it starts with')
  document.querySelector<HTMLElement>('[data-new-conversation-pill="Talking to"] button')!.click()
  await until(() => carol() !== undefined, 'the Agent menu')
  choose(carol()!)
  await until(() => talkingTo() === 'Message Carol…', 'the pick')
  setStart({ agentId: 'bob' })
  await until(() => talkingTo() === 'Message Bob…', 'the Agent asked for again')
})

const chip = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-slot="suggestion"]')].find(
    (button) => button.textContent === text
  )

test('a suggested prompt joins what is already written, and replaces only another one', async () => {
  const client = new Proxy(
    { hasLocalAgent: () => false },
    { get: (target, key) => Reflect.get(target, key) ?? (() => new Promise(() => undefined)) }
  ) as unknown as AgentHqApiClient
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <NewConversationSurface
          agents={agents}
          artifacts={[]}
          client={client}
          draft={draft()}
          onDraftChange={setDraft}
          onStart={async () => undefined}
          projects={[]}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => chip('Plan the next milestone') !== undefined, 'the suggestions')
  chip('Review my open pull requests')!.click()
  await until(() => draft() === 'Review my open pull requests', 'the first prompt')
  chip('Plan the next milestone')!.click()
  await until(() => draft() === 'Plan the next milestone', 'the other prompt')
  setDraft('Only the billing work, please')
  await until(() => document.querySelector('textarea')!.value.startsWith('Only'), 'the typed text')
  chip('Plan the next milestone')!.click()
  await until(() => draft().includes('Plan the next'), 'the prompt')
  expect(draft()).toBe('Only the billing work, please\n\nPlan the next milestone')
})

const send = () => document.querySelector('form')!.requestSubmit()

test('a first message to an Agent archived in another window says so, and goes to nobody else', async () => {
  const client = new Proxy(
    { hasLocalAgent: () => false },
    { get: (target, key) => Reflect.get(target, key) ?? (() => new Promise(() => undefined)) }
  ) as unknown as AgentHqApiClient
  const [listed, setListed] = createSignal(agents)
  const started: string[] = []
  let refreshes = 0
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <NewConversationSurface
          agents={listed()}
          artifacts={[]}
          client={client}
          draft="Check the numbers"
          onDraftChange={() => undefined}
          onStart={async (start) => {
            started.push(start.agentId)
            if (start.agentId === 'bob')
              throw Object.assign(new Error('refused'), { status: 404, code: 'agent_unknown' })
          }}
          projects={[]}
          refreshAgents={async () => {
            refreshes++
            setListed(agents.filter(({ id }) => id !== 'bob'))
          }}
          start={{ agentId: 'bob' }}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => talkingTo() === 'Message Bob…', 'the Agent it starts with')
  send()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(recordedTitles()).toEqual(['Not sent. Bob is no longer available. Your draft is kept.'])
  expect(refreshes).toBe(1)
  // Nobody stands in for Bob until the person picks.
  await until(() => document.querySelector('textarea')!.disabled, 'no Agent')
  send()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(started).toEqual(['bob'])
  document.querySelector<HTMLElement>('[data-new-conversation-pill="Talking to"] button')!.click()
  await until(() => carol() !== undefined, 'the Agent menu')
  choose(carol()!)
  await until(() => talkingTo() === 'Message Carol…', 'the pick')
  send()
  await until(() => started.length === 2, 'the message to Carol')
  expect(started).toEqual(['bob', 'carol'])
})

for (const moved of [false, true])
  test(`a composer that waited for its Agent ${moved ? 'leaves the focus the person moved' : 'takes the keyboard once it can'}`, async () => {
    const client = new Proxy(
      { hasLocalAgent: () => false },
      { get: (target, key) => Reflect.get(target, key) ?? (() => new Promise(() => undefined)) }
    ) as unknown as AgentHqApiClient
    const opener = document.createElement('button')
    const search = document.createElement('input')
    const root = document.createElement('div')
    document.body.append(opener, search, root)
    opener.focus()
    const [known, setKnown] = createSignal<readonly AgentSummary[]>([])
    dispose = render(
      () => (
        <QueryClientProvider client={new QueryClient()}>
          <NewConversationSurface
            agents={known()}
            artifacts={[]}
            client={client}
            draft=""
            onDraftChange={() => undefined}
            onStart={async () => undefined}
            projects={[]}
            workspaceId="workspace-1"
          />
        </QueryClientProvider>
      ),
      root
    )
    await until(() => document.querySelector('textarea')?.disabled === true, 'the waiting composer')
    await Promise.resolve()
    expect(document.activeElement).toBe(opener)
    if (moved) search.focus()
    setKnown(agents)
    await until(() => document.querySelector('textarea')?.disabled === false, 'the composer')
    await Promise.resolve()
    expect(document.activeElement).toBe(moved ? search : document.querySelector('textarea'))
  })
