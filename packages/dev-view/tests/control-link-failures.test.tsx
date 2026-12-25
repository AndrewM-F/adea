// Who can control this computer and who can use an SSH machine, when this computer cannot read or
// change the grants. The DOM is registered before Solid loads because its browser build decides what
// it is when it is imported.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, DevReply, MachineControlGrant } from '@adea-ai/types/dev-runtime'

import type { DevRuntimeService } from '../src/platform'
import { until } from './until'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { Loading } = await import('solid-js')
const { ControlLinksSection, SshMachineGrantsSection } =
  await import('../src/machines/control-links')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const grant = (id: string, input: Partial<MachineControlGrant> = {}): MachineControlGrant => ({
  id,
  peerLabel: 'omarchy',
  peerKind: 'machine',
  access: 'full',
  direction: 'it-controls-this',
  via: 'account',
  grantedAt: '2026-12-20T00:00:00.000Z',
  ...input,
})

/** The section over a runtime that answers with `answer`; a thrown error is its refusal. */
function mount(section: 'here' | 'ssh', answer: (command: DevCommand) => unknown) {
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      const envelope = {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
      }
      try {
        return { ...envelope, ok: true, value: answer(command) } as DevReply
      } catch (error) {
        return { ...envelope, ok: false, error } as DevReply
      }
    },
  } as unknown as DevRuntimeService
  const context = () => ({ view: 'workspace' as const, runtime, scope: SCOPE, revision: 0 })
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        {section === 'here' ? (
          <ControlLinksSection context={context} />
        ) : (
          <SshMachineGrantsSection context={context} target="ssh:devbox" machine="devbox" />
        )}
      </Loading>
    ),
    container
  )
  return container
}

const refusal = (code: string) => ({ code, retryable: false, message: 'refused' })

test('grants that cannot be read are not shown as nobody having access', async () => {
  const container = mount('here', () => {
    throw refusal('corrupt_state')
  })
  await until(() => container.querySelector('[role="status"]') !== null, 'the section')
  expect(container.textContent).not.toContain('No other machine can control this one.')
  expect(container.textContent).toContain("Couldn't read who has access.")
})

test('a runtime that keeps no grants still lists none', async () => {
  const container = mount('here', () => {
    throw refusal('capability_unavailable')
  })
  await until(() => container.querySelector('[role="status"]') !== null, 'the section')
  expect(container.textContent).toContain('No other machine can control this one.')
})

test('grants on an SSH machine that cannot be read are not shown as only you', async () => {
  const container = mount('ssh', () => {
    throw refusal('corrupt_state')
  })
  await until(() => container.querySelector('[role="status"]') !== null, 'the section')
  expect(container.textContent).not.toContain('Only you can use this computer.')
  expect(container.textContent).toContain("Couldn't read who has access.")
})

test('Revoke tries every way a machine connects, and shows what is left', async () => {
  const live = new Map([
    ['serve', grant('serve', { via: 'direct' })],
    ['app', grant('app')],
  ])
  const container = mount('here', (command) => {
    const { id } = command.body as { id?: string }
    if (command.operation === 'dev.machine.grantRevoke') {
      if (id === 'serve') throw refusal('invalid_state')
      live.delete(id!)
      return grant(id!, { revokedAt: '2026-12-21T00:00:00.000Z' })
    }
    return { items: command.operation === 'dev.machine.grantList' ? [...live.values()] : [] }
  })
  const row = () => container.querySelector('[aria-label="Machines that can control this one"] li')
  await until(() => row() !== null, 'the machine')
  expect(row()!.textContent).toContain('Through your account')
  container.querySelector<HTMLButtonElement>('button[aria-label="Revoke omarchy"]')!.click()
  await until(() => !live.has('app'), 'the account grant revoked')
  await until(() => !row()!.textContent!.includes('Through your account'), 'the row read again')
  expect(row()!.textContent).toContain('Paired directly')
})

test('a Revoke that Adea Server has not applied yet says so', async () => {
  const failed = spyOn(toast, 'error').mockImplementation(() => 1)
  const container = mount('here', (command) =>
    // The shell waits a few seconds for the server, then answers with the grant as it still is.
    command.operation === 'dev.machine.grantRevoke'
      ? grant('serve', { via: 'direct' })
      : {
          items:
            command.operation === 'dev.machine.grantList'
              ? [grant('serve', { via: 'direct' })]
              : [],
        }
  )
  const revoke = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Revoke omarchy"]')
  await until(() => revoke() !== null, 'the machine')
  revoke()!.click()
  await until(() => failed.mock.calls.length > 0, 'the message')
  expect(failed.mock.calls[0]![0]).toBe(
    "Adea Server hasn't revoked that access yet. Check that it is running."
  )
  failed.mockRestore()
})
