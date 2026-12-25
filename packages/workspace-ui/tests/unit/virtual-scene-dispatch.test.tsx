import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { MachineNotConnectedError } = await import('@adea-ai/api-client')
const { publishMachineSelection } = await import('../../src/machine-selection')
const { VirtualSceneDispatch, dispatchErrorMessage, dispatchReadiness } =
  await import('../../src/virtual-scene-dispatch')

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

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const machine = (state: 'online' | 'offline') =>
  ({
    runtimeNodeId: 'node-1',
    deviceId: 'dev-1',
    name: 'Desk',
    manager: true,
    state,
    lastSeenAt: null,
  }) as const
const lead = {
  id: 'a-octy',
  workspaceId: 'ws-dispatch',
  name: 'Octy',
  isWorkspaceLead: true,
  lifecycleState: 'active',
} as never
const leadChannel = {
  id: 'c-octy',
  workspaceId: 'ws-dispatch',
  kind: 'direct_agent',
  lifecycleState: 'active',
  agentId: 'a-octy',
} as never

function mount(
  workspaceId: string,
  createMessage: (...args: unknown[]) => Promise<unknown>,
  channel: unknown = leadChannel
) {
  const sent: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <VirtualSceneDispatch
          client={{ createMessage } as never}
          workspaceId={workspaceId}
          lead={lead}
          leadChannel={channel as never}
          about="Launch"
          onSent={(id) => sent.push(id)}
        />
      </QueryClientProvider>
    ),
    root
  )
  return { sent }
}

const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === text)
const textarea = () => document.querySelector('textarea')!
const submit = async () => {
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await settle()
}

test('sends a lead turn through the composer call, in the lead conversation', async () => {
  publishMachineSelection('ws-dispatch', {
    machines: [machine('online')],
    choice: { machine: machine('online'), reason: 'last_used' },
  })
  flush()
  const calls: unknown[][] = []
  const { sent } = mount('ws-dispatch', async (...args) => {
    calls.push(args)
    return { message: { id: 'm-1' }, leadTurn: { intentId: 'int-1', messageId: 'm-1' } }
  })
  button('Message Octy')!.focus()
  button('Message Octy')!.click()
  await settle()
  expect(textarea().value).toBe('About “Launch”: ')
  // The form takes the pressed button's place, and its focus.
  expect(document.activeElement).toBe(textarea())
  textarea().value = 'About “Launch”: draft the release notes'
  textarea().dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  await submit()
  expect(calls).toHaveLength(1)
  const [workspaceId, channelId, input] = calls[0] as [string, string, Record<string, unknown>]
  expect([workspaceId, channelId]).toEqual(['ws-dispatch', 'c-octy'])
  expect(input).toMatchObject({
    bodyText: 'About “Launch”: draft the release notes',
    leadTurn: true,
    mentions: [],
  })
  expect(typeof input.idempotencyKey).toBe('string')
  expect(sent).toEqual(['c-octy'])
  expect(document.activeElement).toBe(button('Message Octy')!)
  expect(recordedToasts).toContainEqual({
    tone: 'success',
    title: 'Sent to Octy. Follow it in the Lead thread.',
  })
})

test('an offline chosen machine says so, and the turn is still sent to wait there', async () => {
  publishMachineSelection('ws-offline', {
    machines: [machine('offline')],
    choice: { machine: machine('offline'), reason: 'chosen' },
  })
  flush()
  expect(dispatchReadiness('ws-offline')).toEqual({
    canSend: true,
    note: 'Octy on Desk is offline. Start ADEA there, or choose another machine in Settings › Octy. Nothing moves to another machine on its own.',
  })
})

test('no machine, or a chosen machine that cannot run turns, refuses to send', () => {
  expect(dispatchReadiness('ws-unconnected').canSend).toBe(false)
  publishMachineSelection('ws-none', {
    machines: [],
    choice: { machine: null, reason: 'no_machine' },
  })
  flush()
  expect(dispatchReadiness('ws-none')).toEqual({
    canSend: false,
    note: 'No machine can run Octy yet.',
  })
})

test('a refused send keeps the draft and says why', async () => {
  publishMachineSelection('ws-refused', {
    machines: [machine('online')],
    choice: { machine: machine('online'), reason: 'last_used' },
  })
  flush()
  mount('ws-refused', async () => {
    throw Object.assign(new Error('mismatch'), { code: 'LEAD_TURN_MACHINE_MISMATCH', status: 409 })
  })
  button('Message Octy')!.click()
  await settle()
  textarea().value = 'go'
  textarea().dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  await submit()
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(
    recordedToasts.some(
      (entry) =>
        entry.tone === 'error' &&
        entry.title.includes('It can only continue there, so nothing was sent to another machine.')
    )
  ).toBe(true)
  expect(textarea().value).toBe('go')
})

test('text typed while a message is on its way stays for the next one', async () => {
  publishMachineSelection('ws-typing', {
    machines: [machine('online')],
    choice: { machine: machine('online'), reason: 'last_used' },
  })
  flush()
  const answer = Promise.withResolvers<unknown>()
  const { sent } = mount('ws-typing', () => answer.promise)
  button('Message Octy')!.click()
  await settle()
  textarea().value = 'go'
  textarea().dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  await submit()
  textarea().value = 'go, then write the notes'
  textarea().dispatchEvent(new Event('input', { bubbles: true }))
  answer.resolve({ message: { id: 'm-1' } })
  await settle()
  expect(sent).toEqual(['c-octy'])
  expect(document.querySelector('textarea')?.value).toBe('go, then write the notes')
})

test('error copy', () => {
  expect(dispatchErrorMessage(new MachineNotConnectedError())).toBe(
    'Connect one of your machines to message Octy.'
  )
  expect(dispatchErrorMessage(new Error('boom'))).toBe(
    'Your message could not be sent. It is kept here; try again.'
  )
})

test('offers nothing when the conversation is not the lead’s own', async () => {
  mount('ws-dispatch', async () => ({}), { ...(leadChannel as object), kind: 'group' })
  await settle()
  expect(button('Message Octy')).toBeUndefined()
})

test('Cancel hands keyboard focus back to Message, and a machine note is read with the field', async () => {
  publishMachineSelection('ws-cancel', {
    machines: [],
    choice: { machine: null, reason: 'no_machine' },
  })
  flush()
  mount('ws-cancel', async () => ({}))
  button('Message Octy')!.click()
  await settle()
  const note = document.getElementById(textarea().getAttribute('aria-describedby')!)
  expect(note?.textContent).toBe('No machine can run Octy yet.')
  button('Cancel')!.focus()
  button('Cancel')!.click()
  await settle()
  expect(document.activeElement).toBe(button('Message Octy')!)
})
