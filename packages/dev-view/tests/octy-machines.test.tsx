// Settings › Octy › Machines (adea#313): Octy's access on this computer and its SSH machines is set
// here; every other machine's is read from it and shown as it stands there. The DOM is registered
// before Solid loads because its browser build decides what it is when imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { OctyMachinesSettings, octyPeerStatus, octySshRow } = await import('../src/machines')
type DevRuntimeService = import('../src/platform').DevRuntimeService

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PEER_SCOPE: Scope = { ...SCOPE, runtimeNodeId: '00000000-0000-4000-8000-000000000009' }

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const reply = (command: DevCommand, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
  }) as DevReply

test('a machine’s answer reads as Octy’s access there, anything else as unknown', () => {
  expect(octyPeerStatus({ access: 'full' })).toBe('full')
  expect(octyPeerStatus({ access: 'off' })).toBe('off')
  expect(octyPeerStatus(undefined)).toBe('unknown')
  expect(octyPeerStatus({ access: 'admin' })).toBe('unknown')
  // An SSH machine's row follows only the grant made from Octy's grant here.
  const here = { access: 'full' as const, grantId: 'octy' }
  const grant = {
    id: 't1',
    peerLabel: 'Octy',
    access: 'view' as const,
    direction: 'it-controls-this' as const,
    via: 'account' as const,
    grantedAt: '2026-12-12T00:00:00.000Z',
    target: 'ssh:devbox' as never,
  }
  expect(octySshRow({ name: 'devbox' }, here, [{ ...grant, controllerGrantId: 'octy' }])).toEqual({
    target: 'ssh:devbox',
    name: 'devbox',
    access: 'view',
    grantId: 't1',
  })
  expect(octySshRow({ name: 'devbox', nickname: 'Build' }, here, [grant]).access).toBe('off')
})

test('sets Octy here and on an SSH machine; other machines show what they hold', async () => {
  const commands: DevCommand[] = []
  let here: { access: 'off' | 'view' | 'full'; grantId?: string } = { access: 'off' }
  let there: unknown[] = []
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const body = command.body as Record<string, unknown>
      if (command.operation === 'dev.machine.octyGet')
        return reply(
          command,
          command.scope.runtimeNodeId === PEER_SCOPE.runtimeNodeId ? { access: 'off' } : here
        )
      if (command.operation === 'dev.machine.octySet') {
        here =
          body.access === 'off'
            ? { access: 'off' }
            : { access: body.access as 'view' | 'full', grantId: 'octy' }
        return reply(command, here)
      }
      if (command.operation === 'dev.machine.list')
        return reply(command, {
          items: [
            {
              name: 'devbox',
              hostname: '10.0.0.4',
              state: 'connected',
              version: '0.1.16',
              temporary: false,
            },
          ],
        })
      if (command.operation === 'dev.machine.grantList') return reply(command, { items: there })
      if (command.operation === 'dev.machine.grantSet') {
        there = [
          {
            id: 't1',
            peerLabel: 'Octy',
            peerKind: 'octy',
            access: body.access,
            direction: 'it-controls-this',
            via: 'account',
            grantedAt: '2026-12-12T00:00:00.000Z',
            target: body.target,
            controllerGrantId: body.grantId,
          },
        ]
        return reply(command, there[0])
      }
      if (command.operation === 'dev.peer.list')
        return reply(command, {
          items: [
            {
              machineId: 'account:rnr_1',
              name: 'Studio',
              via: 'account',
              state: 'reachable',
              grant: 'live',
              access: 'full',
              scope: PEER_SCOPE,
            },
            {
              machineId: 'direct:1',
              name: 'Paired box',
              via: 'direct',
              state: 'reachable',
              grant: 'live',
            },
          ],
        })
      return reply(command, { items: [] })
    },
  } as unknown as DevRuntimeService
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <OctyMachinesSettings runtime={runtime} workspaceId="ws-1" />
      </Loading>
    ),
    container
  )
  await settle()
  const section = container.querySelector('[aria-label="Octy’s machines"]')
  expect(section).not.toBeNull()
  // This computer, its SSH machine, and the account machine; never a direct-only pairing.
  expect(section!.querySelectorAll('[data-slot="host-row"]').length).toBe(3)
  expect(section!.textContent).not.toContain('Paired box')
  const select = (name: string) =>
    section!.querySelector(`select[aria-label="Octy’s access to ${name}"]`) as HTMLSelectElement
  expect(select('This computer').value).toBe('off')
  // What Off, View and Full mean sits behind an info button beside this computer's select.
  expect(section!.querySelector('[aria-label="About Octy’s access"]')).not.toBeNull()
  // No access here, so none through here either.
  expect(select('devbox').disabled).toBe(true)
  expect(section!.textContent).toContain('Needs access to this computer first')
  // The other machine is asked in its own scope, and shows what it keeps.
  const asked = commands.find(
    (command) =>
      command.operation === 'dev.machine.octyGet' &&
      command.scope.runtimeNodeId === PEER_SCOPE.runtimeNodeId
  )
  expect(asked?.body).toEqual({ workspaceId: 'ws-1' })
  expect(section!.textContent).toContain('Asks first')

  select('This computer').value = 'view'
  select('This computer').dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(commands.find((command) => command.operation === 'dev.machine.octySet')?.body).toEqual({
    workspaceId: 'ws-1',
    access: 'view',
  })
  expect(select('This computer').value).toBe('view')
  // Never wider there than here.
  expect(select('devbox').disabled).toBe(false)
  expect(
    (select('devbox').querySelector('option[value="full"]') as HTMLOptionElement).disabled
  ).toBe(true)
  // The row stays the one a person is on; a redrawn one would drop the keyboard's place.
  const devbox = select('devbox')
  select('devbox').value = 'view'
  select('devbox').dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(commands.find((command) => command.operation === 'dev.machine.grantSet')?.body).toEqual({
    grantId: 'octy',
    target: 'ssh:devbox',
    access: 'view',
  })
  expect(select('devbox').value).toBe('view')
  expect(select('devbox')).toBe(devbox)
  dispose()
  container.remove()
})

/** A runtime that answers each operation from `answers`; one it does not name is refused. */
const answering = (answers: Record<string, (command: DevCommand) => unknown>) =>
  ({
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      const answer = answers[command.operation]
      if (answer) return reply(command, await answer(command))
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: false,
        error: { code: 'corrupt_state', message: 'refused', retryable: false },
      } as unknown as DevReply
    },
  }) as unknown as DevRuntimeService

function show(runtime: DevRuntimeService) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <OctyMachinesSettings runtime={runtime} workspaceId="ws-1" />
      </Loading>
    ),
    container
  )
  return {
    container,
    done: () => {
      dispose()
      container.remove()
    },
  }
}

const DEVBOX = { name: 'devbox', hostname: '10.0.0.4', state: 'connected', temporary: false }

test('access that could not be read is never shown as Off', async () => {
  const { container, done } = show(
    answering({
      'dev.machine.list': () => ({ items: [DEVBOX] }),
      'dev.peer.list': () => ({ items: [] }),
    })
  )
  await settle()
  expect(container.textContent).toContain('devbox')
  expect(container.querySelector('select')).toBeNull()
  expect(container.textContent?.match(/Can’t check/g)?.length).toBe(2)
  done()
})

test('a machine that does not answer holds up only its own row', async () => {
  let access = 'off'
  const never = Promise.withResolvers<unknown>()
  const { container, done } = show(
    answering({
      'dev.machine.octyGet': (command) =>
        command.scope.runtimeNodeId === PEER_SCOPE.runtimeNodeId
          ? never.promise
          : { access, ...(access === 'off' ? {} : { grantId: 'octy' }) },
      'dev.machine.octySet': (command) => {
        access = (command.body as { access: string }).access
        return { access, grantId: 'octy' }
      },
      'dev.machine.list': () => ({ items: [] }),
      'dev.peer.list': () => ({
        items: [
          {
            machineId: 'account:rnr_1',
            name: 'Studio',
            via: 'account',
            state: 'unreachable',
            grant: 'live',
            scope: PEER_SCOPE,
          },
        ],
      }),
    })
  )
  await settle()
  const select = () => container.querySelector('select')!
  expect(select().disabled).toBe(false)
  expect(container.textContent).toContain('Checking')
  select().value = 'full'
  select().dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  // The new access shows at once, not when the other machine gives up.
  expect(select().value).toBe('full')
  never.resolve({ access: 'view' })
  await settle()
  expect(container.textContent).not.toContain('Checking')
  done()
})

test('without the local runtime it says where to set it', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => <OctyMachinesSettings runtime={undefined} workspaceId="ws-1" />,
    container
  )
  await settle()
  expect(container.textContent).toContain('Needs ADEA Desktop on this computer.')
  dispose()
  container.remove()
})
