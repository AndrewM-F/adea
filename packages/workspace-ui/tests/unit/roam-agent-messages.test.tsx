import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamAgentMessagesOps } from '@adea-ai/types/roam/agent-messages'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { RoamAgentMessagesSetting } = await import('../../src/roam/agent-messages-setting')
const { RoamSessionAgentMessages } = await import('../../src/roam/session-agent-messages')
const { fakeRoam } = await import('../fixtures/roam-connection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, input')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )
const checked = (name: string) => {
  const control = named(name)
  return control instanceof HTMLInputElement
    ? control.checked
    : control?.getAttribute('aria-checked') === 'true'
}
const off = { on: false, read: false, stop: false, chosen: true }

test('messages are off until turned on, and each permission is its own choice', async () => {
  let state = off
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.status': () => state,
    'agentMessages.turnOn': (input: { read: boolean; stop: boolean }) =>
      (state = { ...input, on: true, chosen: true }),
    'agentMessages.turnOff': () => (state = off),
  })
  dispose = render(() => <RoamAgentMessagesSetting roam={roam.connection} />, document.body)
  await settle()
  expect(checked('Agents can message each other')).toBe(false)
  expect(named('Stop each other’s work')).toBeUndefined()

  named('Agents can message each other')!.click()
  await settle()
  expect(state).toEqual({ on: true, read: true, stop: false, chosen: true })
  named('Stop each other’s work')!.click()
  await settle()
  expect(state).toEqual({ on: true, read: true, stop: true, chosen: true })
  named('Agents can message each other')!.click()
  await settle()
  expect(state).toEqual(off)
  expect(checked('Agents can message each other')).toBe(false)
})

test('a refused change says why and shows what still holds', async () => {
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.status': () => off,
    'agentMessages.turnOn': () => {
      throw new RoamError('forbidden', 'workspace_spend_unavailable')
    },
  })
  dispose = render(
    () => (
      <>
        <RoamAgentMessagesSetting roam={roam.connection} />
        <Toaster />
      </>
    ),
    document.body
  )
  await settle()
  named('Agents can message each other')!.click()
  await settle()
  expect(text()).toContain('work this workspace pays for')
  expect(checked('Agents can message each other')).toBe(false)
})

test('a session shows who wrote to it and takes only replies when told', async () => {
  const opened: string[] = []
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.inbox': () => ({ inbox: 'open', set: false, private: false }),
    'agentMessages.setInbox': ({ inbox }: { inbox: string }) => ({
      inbox,
      set: true,
      private: false,
    }),
    'agentMessages.received': ({ before }: { before?: number }) =>
      before
        ? { messages: [{ entry: 3, from: { session: 's3', name: 'Tester' }, text: 'Red' }] }
        : {
            messages: [
              { entry: 9, from: { session: 's2', name: 'Planner' }, text: 'Use <b>v2</b>' },
            ],
            next: 9,
          },
  })
  dispose = render(
    () => (
      <RoamSessionAgentMessages
        roam={roam.connection}
        session="s1"
        onOpenSession={(session) => opened.push(session)}
      />
    ),
    document.body
  )
  await settle()
  expect(text()).toContain('Planner')
  // An agent's words are text, never markup.
  expect(text()).toContain('Use <b>v2</b>')
  named('Open Planner')!.click()
  expect(opened).toEqual(['s2'])
  named('Show more')!.click()
  await settle()
  expect(text()).toContain('Tester')
  named('Only replies')!.click()
  await settle()
  expect(roam.calls.at(-1)).toEqual({
    op: 'agentMessages.setInbox',
    input: { session: 's1', inbox: 'replies' },
  })
})

test('a private session cannot be opened to other agents', async () => {
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.inbox': () => ({ inbox: 'replies', set: false, private: true }),
    'agentMessages.received': () => ({ messages: [] }),
  })
  dispose = render(
    () => <RoamSessionAgentMessages roam={roam.connection} session="s1" />,
    document.body
  )
  await settle()
  expect(text()).toContain('This session is private')
  named('Any agent')!.click()
  await settle()
  expect(roam.calls.some((call) => call.op === 'agentMessages.setInbox')).toBe(false)
})

test('a refusal is said even when something new came meanwhile', async () => {
  const answer = Promise.withResolvers<never>()
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.inbox': () => ({ inbox: 'replies', set: true, private: false }),
    'agentMessages.received': () => ({ messages: [] }),
    'agentMessages.setInbox': () => answer.promise,
  })
  const [revision, setRevision] = createSignal(1)
  dispose = render(
    () => (
      <>
        <RoamSessionAgentMessages roam={roam.connection} session="s1" revision={revision()} />
        <Toaster />
      </>
    ),
    document.body
  )
  await settle()
  named('Any agent')!.click()
  await settle()
  setRevision(2)
  await settle()
  answer.reject(new RoamError('forbidden', 'spend_limit_reached'))
  await settle()
  expect(text()).toContain('Your spending limit is reached')
})

test('a message that arrives while the choice is saved is still shown', async () => {
  const answer = Promise.withResolvers<unknown>()
  const page = Promise.withResolvers<unknown>()
  let reads = 0
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.inbox': () => ({ inbox: 'open', set: true, private: false }),
    'agentMessages.received': () => {
      reads += 1
      return reads === 2 ? page.promise : { messages: reads === 1 ? [] : [late] }
    },
    'agentMessages.setInbox': () => answer.promise,
  })
  const late = { entry: 3, from: { session: 's3', name: 'Tester' }, text: 'Just in' }
  const [revision, setRevision] = createSignal(1)
  dispose = render(
    () => <RoamSessionAgentMessages roam={roam.connection} session="s1" revision={revision()} />,
    document.body
  )
  await settle()
  setRevision(2)
  await settle()
  named('Only replies')!.click()
  await settle()
  page.resolve({ messages: [late] })
  await settle()
  answer.resolve({ inbox: 'replies', set: true, private: false })
  await settle()
  expect(text()).toContain('Just in')
})

test('nobody is offered as a sender while agent messages are off', async () => {
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.status': () => off,
    'agentMessages.inbox': () => ({ inbox: 'open', set: false, private: false }),
    'agentMessages.received': () => ({ messages: [] }),
  })
  dispose = render(
    () => <RoamSessionAgentMessages roam={roam.connection} session="s1" />,
    document.body
  )
  await settle()
  expect(text()).toContain('No agent.')
  expect(named('Any agent')).toBeUndefined()
})

const messageFrom = (entry: number, name: string) => ({
  entry,
  from: { session: `s${entry}`, name },
  text: 'Hi',
})

test('Open keeps the focus when another message comes in', async () => {
  let reads = 0
  const roam = fakeRoam<RoamAgentMessagesOps>({
    'agentMessages.inbox': () => ({ inbox: 'open', set: true, private: false }),
    'agentMessages.received': () => {
      reads += 1
      return {
        messages: [...(reads > 1 ? [messageFrom(4, 'Planner')] : []), messageFrom(3, 'Tester')],
      }
    },
  })
  const [revision, setRevision] = createSignal(1)
  dispose = render(
    () => (
      <RoamSessionAgentMessages
        roam={roam.connection}
        session="s1"
        revision={revision()}
        onOpenSession={() => {}}
      />
    ),
    document.body
  )
  await settle()
  const open = named('Open Tester')!
  open.focus()
  setRevision(2)
  await settle()
  expect(named('Open Planner')).toBeDefined()
  expect(named('Open Tester') === open).toBe(true)
  expect(document.activeElement === open).toBe(true)
})
