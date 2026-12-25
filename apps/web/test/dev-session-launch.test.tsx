import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { DevSessionLaunch } = await import('../src/components/dev-session-launch')
const { settingsApp } = await import('../../../packages/apps/src/settings/app')
const { until } = await import('../../../packages/dev-view/tests/until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a session with no harness to start names the settings page that lists harnesses', async () => {
  const scope = {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <DevSessionLaunch
        client={{ getWorkspace: () => Promise.reject(new Error('offline')) } as never}
        runtime={
          {
            execute: async (command: { operation: string }) => ({
              schemaVersion: 1,
              operation: command.operation,
              requestId: 'fixture',
              observedAt: '2026-01-01T00:00:00.000Z',
              ok: true,
              value: { items: [], freshness: [] },
            }),
          } as never
        }
        model={{ launch: () => Promise.reject(new Error('unexpected launch')) } as never}
        conversation={{ runtimeSessionId: 'session', scope, archived: false } as never}
        workspaceId={scope.workspaceId}
        onLaunched={() => undefined}
        onShowTerminal={() => undefined}
      />
    ),
    host
  )
  try {
    await until(() => host.innerHTML.includes('No harness ready'))
    const page = /Settings › (\w+)/.exec(host.innerHTML)?.[1]
    const listed = settingsApp.settingsPages?.find((candidate) => candidate.id === 'machine-agents')
    expect(page).toBe(listed?.label)
  } finally {
    dispose()
    host.remove()
  }
})
