import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks/wsp_1/task_1' })

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
const connect = mock(async (): Promise<string> => 'no_machine')
const router = await import('@tanstack/solid-router')
void mock.module('@tanstack/solid-router', () => ({ ...router, useNavigate: () => () => {} }))
void mock.module('../src/lib/remote-relay', () => ({ connectRemoteWorkspace: connect }))
// The task itself is not what this is about.
void mock.module('@adea-ai/workspace-ui/task-overview-detail', () => ({
  TaskOverviewDetail: () => 'The task',
}))
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { TaskPanel } = await import('../src/components/remote/tasks/task-panel')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function open(): Promise<string> {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => [
      createComponent(TaskPanel, {
        item: {
          id: 'task_1',
          status: 'working',
          channelId: 'chn_1',
          task: { id: 'task_1', workspaceId: 'wsp_1' },
        },
        workspace: { id: 'wsp_1', name: 'Home', agents: [], projects: [] },
        draft: '',
      } as never),
      createComponent(Toaster, {}),
    ],
    host
  )
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
  return document.body.textContent ?? ''
}

test.each([
  ['no machine is online', async () => 'no_machine', 'No machine is online'],
  [
    'the connection failed',
    async () => Promise.reject(new Error('Refused')),
    "Couldn't connect to a machine",
  ],
] as const)('an open task says when %s', async (_what, answer, said) => {
  connect.mockImplementation(answer)
  const shown = await open()
  expect(shown).toContain('The task')
  expect(shown).toContain(`${said}, so live steps and replies wait`)
})
