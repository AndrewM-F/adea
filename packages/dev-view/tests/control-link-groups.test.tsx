// Who can control this computer lists a machine once, however many ways it connects.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MachineControlGrant } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ControlLinksPane, SshMachineGrantsPane, grantGroupDescription, grantsByMachine } =
  await import('../src/machines/control-links')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const grant = (id: string, input: Partial<MachineControlGrant>): MachineControlGrant => ({
  id,
  peerLabel: 'omarchy',
  peerKind: 'machine',
  access: 'view',
  direction: 'it-controls-this',
  via: 'account',
  grantedAt: '2026-12-20T00:00:00.000Z',
  ...input,
})

const grants = [
  grant('a', {}),
  grant('b', { peerLabel: 'Omarchy', via: 'ssh', access: 'full', direction: 'both' }),
  grant('c', { peerLabel: 'Your browser or app session', peerKind: 'session' }),
  grant('d', { peerLabel: 'Your browser or app session', peerKind: 'session' }),
]

test('grants group by machine; sessions stay one row each', () => {
  const groups = grantsByMachine(grants)
  expect(groups.map((group) => group.grants.map((entry) => entry.id))).toEqual([
    ['a', 'b'],
    ['c'],
    ['d'],
  ])
  expect(grantGroupDescription(groups[0]!)).toBe(
    'Machine · Through your account · Over SSH · Both ways'
  )
})

test('one row per machine, and its Revoke revokes every way it connects', () => {
  const revoked: Array<string | readonly string[]> = []
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <ControlLinksPane
        grants={grants}
        links={[]}
        busy={false}
        onRevoke={(ids) => revoked.push(ids)}
      />
    ),
    root
  )
  try {
    const rows = root.querySelectorAll('[aria-label="Machines that can control this one"] li')
    expect(rows).toHaveLength(3)
    expect(rows[0]!.textContent).toContain('Can run work')
    root.querySelector<HTMLButtonElement>('button[aria-label="Revoke omarchy"]')!.click()
    expect(revoked).toEqual([['a', 'b']])
  } finally {
    dispose()
    root.remove()
  }
})

test('a new reading of who can use an SSH machine keeps each row and its focus', () => {
  const [controllers, setControllers] = createSignal([grant('a', {})])
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <SshMachineGrantsPane
        machine="Build box"
        controllers={controllers()}
        accessOf={() => 'view'}
        busy={false}
        onSetAccess={() => undefined}
      />
    ),
    root
  )
  try {
    const select = root.querySelector<HTMLSelectElement>('select[aria-label="Access for omarchy"]')!
    select.focus()
    setControllers([grant('a', { access: 'full' })])
    flush()
    expect(document.activeElement).toBe(select)
    expect(root.textContent).toContain('omarchy')
  } finally {
    dispose()
    root.remove()
  }
})
