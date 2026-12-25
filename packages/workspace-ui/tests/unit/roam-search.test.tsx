// Roam's sessions and messages in the workspace search.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSearchOps } from '@adea-ai/types/roam/search'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { WorkspaceSearchDialog } = await import('../../src/workspace-utility-dialogs')
const { fakeRoam } = await import('./roam-views-fake')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const rows = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => row.textContent)

const type = (text: string) => {
  const input = document.querySelector<HTMLInputElement>('input')!
  input.value = text
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

function mount(roam?: RoamConnection<RoamSearchOps>, scopeChannelId?: string) {
  const selected: unknown[] = []
  dispose = render(
    () => (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <WorkspaceSearchDialog
          agents={[]}
          artifacts={[]}
          channels={[]}
          client={{ searchWorkspace: async () => ({ results: [] }) } as unknown as AgentHqApiClient}
          onClose={() => undefined}
          online
          onSelect={(result) => selected.push(result)}
          open
          projects={[]}
          {...(roam ? { roam } : {})}
          {...(scopeChannelId ? { scopeChannelId } : {})}
          tasks={[]}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return selected
}

const path = [{ workspace: 'wsp_1', kind: 'folder', name: 'Launch' }]
const session = { session: 'ses_1', title: 'Falcon notes', path, touchedAt: 1, attention: 'none' }
const message = {
  session: 'ses_2',
  conversation: 'main',
  entry: 9,
  role: 'assistant',
  messageAt: 1,
  snippet: 'the falcon lands at noon',
  place: { title: 'Schedule', path },
}

test('lists sessions and messages, and opens the exact entry', async () => {
  const roam = fakeRoam<RoamSearchOps>({
    'search.sessions': () => ({ hits: [session], partial: false }),
    'search.messages': () => ({ hits: [message], partial: false }),
  })
  const selected = mount(roam.connection)
  type('falcon')
  await until(() => rows().some((row) => row?.includes('Schedule')), 'the message')
  expect(rows()).toContain('Falcon notes Session · Launch')
  expect(rows()).toContain('the falcon lands at noon Schedule · Agent reply')
  const row = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
    option.textContent!.includes('Schedule')
  )!
  row.click()
  expect(selected).toEqual([
    expect.objectContaining({
      kind: 'roam-message',
      target: { session: 'ses_2', conversation: 'main', entry: 9 },
    }),
  ])
})

test('asks again for every query and drops what the person may no longer see', async () => {
  let allowed = true
  const roam = fakeRoam<RoamSearchOps>({
    'search.sessions': () => ({ hits: [], partial: false }),
    'search.messages': () => {
      if (!allowed) throw new RoamError('forbidden')
      return { hits: [message], partial: false }
    },
  })
  mount(roam.connection)
  type('falcon')
  await until(() => rows().length === 1, 'the message')
  allowed = false
  type('falcon l')
  await until(() => rows().length === 0, 'the message to leave')
  expect(roam.calls.filter(({ op }) => op === 'search.messages').length).toBe(2)
})

test('a conversation’s own search does not ask Roam', async () => {
  const roam = fakeRoam<RoamSearchOps>()
  mount(roam.connection, 'channel-1')
  type('falcon')
  await until(() => document.body.textContent!.includes('No message matches'), 'the empty result')
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(roam.calls).toEqual([])
})
