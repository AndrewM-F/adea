// Finding a paired machine's dev servers from the keyboard: the button pressed keeps the focus
// while it works, and the outcome is said.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { PeerPreviewPorts } = await import('../src/peers/peer-preview-ports')
const { until } = await import('./until')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

test('finding dev servers keeps the focus and says what was found', async () => {
  const port = {
    id: 'p1',
    port: 5173,
    runtimeSessionId: 'session-1',
    scope,
    owner: 'adea',
    state: 'observed',
  }
  const answers: Array<() => void> = []
  const runtime = {
    preferenceScope: () => scope,
    execute: () =>
      new Promise((resolve) => answers.push(() => resolve({ ok: true, value: { items: [port] } }))),
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PeerPreviewPorts
        runtime={runtime as never}
        session={{ machineId: 'm1', scope, sessionId: 'session-1', worktreeId: 'w1' }}
      />
    ),
    host
  )
  flush()
  const find = host.querySelector('button')!
  find.focus()
  find.click()
  flush()
  expect(find.disabled).toBe(false)
  find.click()
  expect(answers).toHaveLength(1)
  answers[0]!()
  const said = () => host.querySelector('[role="status"]')?.textContent
  await until(() => said() === '1 dev server found.', 'the outcome')
  expect(document.activeElement === find).toBe(true)
  expect(host.textContent).toContain('Preview port 5173')
  dispose()
  host.remove()
})
