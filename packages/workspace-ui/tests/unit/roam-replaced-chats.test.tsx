// Which chats Roam took over, and where they are listed.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { createReplacedChats } = await import('../../src/roam/replaced-chats')
const { EarlierConversationsList } = await import('../../src/roam/earlier-list')
const { Button } = await import('@adea-ai/ui/components/ui/button')
const { RoamPane } = await import('../../src/roam/roam-pane')
const { ROAM_LIST_SECTIONS } = await import('../../src/roam/areas')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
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

function chats() {
  let port: object | undefined = {}
  const listeners = new Set<() => void>()
  const [roam, setRoam] = createSignal(true)
  const [lead, setLead] = createSignal<string | undefined>('octy')
  const [tasks, setTasks] = createSignal<readonly any[]>([])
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
      roam,
      lead,
      tasks,
    })
  })
  flush()
  return {
    replaced,
    change(run: () => void) {
      run()
      flush()
    },
    setRoam,
    setLead,
    setTasks,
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
