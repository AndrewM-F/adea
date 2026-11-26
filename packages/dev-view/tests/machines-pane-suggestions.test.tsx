// The add flow's suggestions: SSH config hosts by alias, tailnet machines by their short name with
// a tailnet mark, and picking a tailnet machine adds it under that name. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { SshConfigHost } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MachinesPane } = await import('../src/machines/machines-pane')
type MachineDraft = import('../src/machines/machines-controller').MachineDraft

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function noop(): void {}

const HOSTS: SshConfigHost[] = [
  { alias: 'devbox', hostname: '10.0.0.4', port: 22, user: 'dev', known: true },
  {
    alias: 'nas.tail1234.ts.net',
    hostname: 'nas.tail1234.ts.net',
    port: 22,
    known: false,
    source: 'tailscale',
    label: 'nas',
  },
]

test('tailnet machines are suggested by short name and added under it', async () => {
  const started: MachineDraft[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <MachinesPane
        machines={[]}
        roots={[]}
        busy={false}
        add={{ step: 'idle' }}
        configHosts={HOSTS}
        gitStatus={() => undefined}
        onStartAdd={(draft) => started.push(draft)}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
      />
    ),
    container
  )
  const buttons = () => [...container.querySelectorAll('button')]
  buttons()
    .find((button) => button.textContent === 'Add machine')!
    .click()
  await settle()
  const list = container.querySelector('[aria-label="Suggested hosts"]')!
  expect(list).not.toBeNull()
  const rows = [...list.querySelectorAll('li')]
  // Each row reads its name, then where ssh will go.
  expect(rows.map((row) => row.textContent)).toEqual([
    'devboxdev@10.0.0.4',
    'nasnas.tail1234.ts.net',
  ])
  expect(rows[1]!.querySelector('[aria-label="On your tailnet"]')).not.toBeNull()
  expect(rows[0]!.querySelector('[aria-label="On your tailnet"]')).toBeNull()
  rows[1]!.querySelector('button')!.click()
  await settle()
  expect(started).toEqual([{ name: 'nas', host: 'nas.tail1234.ts.net' }])
  dispose()
  container.remove()
})
