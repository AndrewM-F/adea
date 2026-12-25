// Settings › Workspaces › Machines lists the person's machines even when it opened while the app
// was still connecting to this computer's runtime.
import { afterAll, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { WorkspaceMachinesPane } = await import('../../src/workspace-machines-pane')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('lists the other machines once the runtime is ready', async () => {
  const scope = { accountId: 'account', workspaceId: 'w1', runtimeNodeId: 'node' }
  const [ready, setReady] = createSignal(false)
  const runtime = {
    state: () => (ready() ? { status: 'ready' } : { status: 'unavailable', reason: 'unavailable' }),
    preferenceScope: () => (ready() ? scope : undefined),
    execute: async (command: { operation: string }) => ({
      ok: true,
      value: {
        items: command.operation === 'dev.machine.list' ? [{ name: 'devbox', host: 'devbox' }] : [],
      },
    }),
  } as unknown as DevRuntimeService
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <WorkspaceMachinesPane runtime={runtime} workspaceId="w1" />, host)
  const rows = () =>
    [...host.querySelectorAll('[data-workspace-machine]')].map((row) =>
      row.getAttribute('data-workspace-machine')
    )
  try {
    await until(() => rows().length === 1, 'this computer')
    setReady(true)
    await until(() => rows().includes('ssh:devbox'), 'the SSH machine')
  } finally {
    dispose()
  }
})
