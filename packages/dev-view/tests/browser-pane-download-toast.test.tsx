// A page's download is refused by the lane, and the pane says so in a toast: one for each attempt,
// never a stack. The DOM is registered before the components load because Solid's browser build
// decides what it is when imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, DevStreamFrame, Scope } from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime-browser'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { BrowserPane } = await import('../src/browser/browser-pane')
const { promisesSettled, until } = await import('./until')
type DevRuntimeService = import('../src/platform').DevRuntimeService
type DevUtilityContext = import('../src/utility-context').DevUtilityContext

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const TITLE = 'Downloads are off in browser panes'
/** How many times the toast is on screen. */
const shown = () => document.body.textContent!.split(TITLE).length - 1

test('a refused download shows one toast per attempt, with the way to save the file', async () => {
  const receivers: ((frame: DevStreamFrame) => void)[] = []
  const lane = {
    id: 'lane-1',
    scope: SCOPE,
    runtimeSessionId: 'session-1',
    kind: 'task_owned',
    state: 'ready',
    generation: 1,
    automationOwner: 'agent',
    profileId: 'profile-000000000000000000',
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    streams: () => ({
      connect: (
        grant: { id: string },
        handlers: Readonly<{ onFrame: (frame: DevStreamFrame) => void }>
      ) => {
        if (grant.id === 'dev.browser.attach') receivers.push(handlers.onFrame)
        return { open: true, send: () => undefined, close: () => undefined }
      },
    }),
    execute: async (command: DevCommand) =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value:
          command.operation === 'dev.browser.lanes'
            ? { items: [lane] }
            : { id: command.operation, items: [], expiresAt: '2099-01-01T00:00:00Z' },
      }) as unknown as DevReply,
  } as unknown as DevRuntimeService
  const context = (): DevUtilityContext => ({
    view: 'dev',
    runtime,
    scope: SCOPE,
    projectId: 'project-1',
    runtimeSessionId: 'session-1',
    sessionGeneration: 1,
    revision: 1,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <>
        <Loading fallback={null}>
          <BrowserPane context={context} />
        </Loading>
        <Toaster />
      </>
    ),
    host
  )
  await until(() => receivers.length > 0, 'the page stream')
  const refuse = (sequence: string) =>
    receivers.at(-1)!({
      type: 'data',
      sequence,
      bytes: encodeCbor({ kind: 'download' }),
    } as DevStreamFrame)

  expect(shown()).toBe(0)
  refuse('1')
  await until(() => shown() === 1, 'the toast')
  expect(document.body.textContent).toContain('choose Open in default browser from the More menu')
  refuse('2')
  refuse('3')
  await promisesSettled()
  await until(() => shown() === 1, 'a single toast again')
  await promisesSettled()
  expect(shown()).toBe(1)
  dispose()
})
