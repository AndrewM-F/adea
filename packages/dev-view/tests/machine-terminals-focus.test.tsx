// The terminal buttons over a folder or session on another machine: a program's status changes by
// itself every few seconds, and the button the keyboard is on must stay the same button.
import { afterAll, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LocationTerminalPane } = await import('../src/locations/location-terminal-pane')
const { PeerSessionPane } = await import('../src/peers/peer-session-pane')
const { pause } = await import('./until')

afterAll(async () => {
  jest.useRealTimers()
  await GlobalRegistrator.unregister()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

for (const [name, view] of [
  [
    'a folder',
    (runtime: never) => (
      <LocationTerminalPane
        runtime={runtime}
        scope={scope}
        location={
          {
            machine: 'lab',
            connection: 'connected',
            root: { id: 'w1', label: 'code', path: '/code', runtimeSessionId: 's1' },
          } as never
        }
        capabilityStatus="unavailable"
        canManage
      />
    ),
  ],
  [
    'a session',
    (runtime: never) => (
      <PeerSessionPane
        runtime={runtime}
        target={
          {
            access: 'full',
            machineId: 'account:m1',
            machineTitle: 'Rack',
            projectName: 'One',
            scope,
            session: { id: 's1', worktreeId: 'w1', title: 'Fix it' },
          } as never
        }
        capabilityStatus="unavailable"
      />
    ),
  ],
] as const) {
  test(`${name}: a status that changes keeps the terminal's button and focus`, async () => {
    jest.useFakeTimers()
    let state = 'idle'
    const runtime = {
      state: () => ({ status: 'ready' }),
      execute: async ({ operation }: { operation: string }) =>
        operation === 'dev.terminal.list'
          ? {
              ok: true,
              value: {
                items: [
                  {
                    id: 't1',
                    worktreeId: 'w1',
                    runtimeSessionId: 's1',
                    state: 'running',
                    generation: 1,
                    agentStatus: { state },
                  },
                ],
              },
            }
          : { ok: true, value: { items: [] } },
    } as never
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => view(runtime), host)
    await pause(50)
    const button = () =>
      [...host.querySelectorAll('button')].find((item) => item.textContent?.includes('Terminal 1'))
    expect(button()?.textContent).toContain('Idle')
    button()!.focus()
    state = 'working'
    await pause(4_100)
    expect(button()?.textContent).toContain('Working')
    expect(document.activeElement).toBe(button()!)
    dispose()
    host.remove()
    jest.useRealTimers()
  })
}
