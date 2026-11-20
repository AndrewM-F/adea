import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { WorkspaceSearchDialog } = await import('../../src/workspace-utility-dialogs')
type PrivateContentResolver = import('../../src/platform').PrivateContentResolver

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const task = (id: string) => ({ id, title: `Task ${id}` }) as TaskSummary

test('private search runs once per query and reads each matched message once', async () => {
  const searches: string[] = []
  const reads: string[] = []
  const privateContent = {
    read: async () => ({ plaintext: '' }),
    search: async ({ query }: { query: string }) => {
      searches.push(query)
      return [
        { contentId: 'content-1', contentType: 'message_body', messageId: 'm1', snippet: query },
      ]
    },
  } as unknown as PrivateContentResolver
  const client = {
    getMessage: async (_workspaceId: string, messageId: string) => {
      reads.push(messageId)
      return { message: { channelId: 'channel-1', id: messageId } }
    },
  } as unknown as AgentHqApiClient
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>([task('t1')])
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={[]}
          artifacts={[]}
          channels={[]}
          client={client}
          onClose={() => undefined}
          online
          onSelect={() => undefined}
          open
          privateContent={privateContent}
          projects={[]}
          scopeChannelId="channel-1"
          tasks={tasks()}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const input = document.querySelector<HTMLInputElement>('input')!
  const search = async (text: string) => {
    input.value = text
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await wait(250)
  }
  await search('plan')
  expect(searches).toEqual(['plan'])
  // A task-list refresh while the palette is open does not search the device again.
  setTasks([task('t1'), task('t2')])
  await wait(20)
  expect(searches).toEqual(['plan'])
  // A second query that matches the same message does not read it again.
  await search('planning')
  expect(searches).toEqual(['plan', 'planning'])
  expect(reads).toEqual(['m1'])
})
