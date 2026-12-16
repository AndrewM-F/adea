// Settings › Machines › Your machines renders the same machines as the Agents pane, read under the local
// runtime's preference scope (Settings has no Dev session), with Add machine as its action. The
// DOM is registered before Solid loads because its browser build decides what it is when imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import {
  RESTART_DESKTOP_IN_FULL_MODE,
  type DevCommand,
  type DevReply,
  type Scope,
} from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { MachinesSettings, SshMachineGrantsSettings } = await import('../src/machines')
type DevRuntimeService = import('../src/platform').DevRuntimeService

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(
  runtime: DevRuntimeService | undefined,
  onOpenMachinePage?: (machineId: string, page: 'execution' | 'agents') => void
) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <MachinesSettings runtime={runtime} {...(onOpenMachinePage ? { onOpenMachinePage } : {})} />
      </Loading>
    ),
    container
  )
  return { container, dispose: () => (dispose(), container.remove()) }
}

test('lists the runtime’s machines under its preference scope, with Add machine', async () => {
  const commands: DevCommand[] = []
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value =
        command.operation === 'dev.machine.list'
          ? {
              items: [
                {
                  name: 'devbox',
                  hostname: '10.0.0.4',
                  state: 'connected',
                  version: '0.1.16',
                  temporary: false,
                },
              ],
            }
          : { items: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime)
  await settle()
  const section = container.querySelector(
    'section[aria-label="Your machines"], [aria-label="Your machines"]'
  )
  expect(section).not.toBeNull()
  expect(section!.textContent).toContain('devbox')
  // This computer is always first, then the machines.
  const rows = [...section!.querySelectorAll('ul[aria-label="Your machines"] > li')]
  expect(rows[0]?.getAttribute('data-machine-id')).toBe('local')
  expect(rows[0]?.textContent).toContain('This computer')
  expect(rows[1]?.getAttribute('data-machine-id')).toBe('ssh:devbox')
  expect(rows[1]?.textContent).toContain('Online')
  // An SSH machine shows how it is connected and nothing about Adea it did not report.
  expect(
    [...rows[1]!.querySelectorAll('[data-slot="badge"]')].map((badge) => badge.textContent)
  ).toEqual(['SSH'])
  expect(
    [...section!.querySelectorAll('button')].some((button) => button.textContent === 'Add machine')
  ).toBe(true)
  // Settings is its own page: no link back to itself.
  expect(section!.textContent).not.toContain('Manage')
  const list = commands.find((command) => command.operation === 'dev.machine.list')
  expect(list?.scope).toEqual(SCOPE)
  dispose()
})

test('the running client-only desktop offers only outbound Direct pairing', async () => {
  const commands: DevCommand[] = []
  const secondaryReply = Promise.withResolvers<void>()
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const envelope = {
        schemaVersion: 1 as const,
        operation: command.operation,
        requestId: command.requestId,
      }
      if (command.operation === 'dev.machine.list') {
        return {
          ...envelope,
          ok: false,
          error: {
            code: 'capability_unavailable',
            retryable: false,
            message: 'Local machines are unavailable in client-only mode.',
            remediation: { action: RESTART_DESKTOP_IN_FULL_MODE },
          },
        }
      }
      if (
        command.operation === 'dev.machine.roots' ||
        command.operation === 'dev.peer.list' ||
        command.operation === 'dev.machine.grantList'
      )
        await secondaryReply.promise
      if (command.operation === 'dev.machine.nearby') {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        return {
          ...envelope,
          ok: true,
          value: { status: 'on', items: [], observedAt: new Date().toISOString() },
        } as DevReply
      }
      return { ...envelope, ok: true, value: { items: [] } } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime)
  try {
    await settle()
    const button = [...container.querySelectorAll('button')].find(
      (entry) => entry.textContent === 'Add machine'
    )
    expect(button).toBeDefined()
    expect(
      commands.some(
        (command) =>
          command.operation === 'dev.machine.roots' || command.operation === 'dev.peer.list'
      )
    ).toBe(false)
    expect(commands.some((command) => command.operation === 'dev.machine.grantList')).toBe(true)
    button!.click()
    await settle()
    // The sheet is portalled outside the Settings container.
    const ways = document.querySelector('[aria-label="Ways to add a machine"]')
    expect(ways).not.toBeNull()
    expect(ways?.textContent).toContain('Direct pair')
    expect(ways?.textContent).not.toContain('SSH')
    expect(ways?.textContent).not.toContain('Adea Connect')
    expect(commands.some((command) => command.operation === 'dev.machine.sshHosts')).toBe(false)

    const direct = [...ways!.querySelectorAll('button')].find((entry) =>
      entry.textContent?.includes('Direct pair')
    )
    expect(direct).toBeDefined()
    direct!.click()
    await settle()
    expect(document.querySelector('[aria-label="Direction"]')).toBeNull()
    expect(commands.filter((command) => command.operation === 'dev.machine.nearby')).toHaveLength(1)
    const form = document.querySelector<HTMLFormElement>('form[aria-label="Pair with a code"]')
    expect(form).not.toBeNull()
    const invite = form!.querySelector<HTMLInputElement>('input[name="invite"]')!
    invite.value = 'adea-pair:01ab23cd@192.0.2.1:3290'
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await settle()
    expect(
      commands.find((command) => command.operation === 'dev.machine.directPair')?.body
    ).toMatchObject({
      direction: 'this-controls-it',
    })
  } finally {
    secondaryReply.resolve()
    dispose()
  }
})

test('a paired machine shows Direct pair and the Adea install it reported', async () => {
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      const value =
        command.operation === 'dev.machine.directList'
          ? {
              items: [
                {
                  id: 'd1',
                  name: 'studio',
                  addresses: ['192.168.1.20:3290'],
                  machineCode: '7K2M-9QXA-3HPT-W4DE',
                  sessionCode: 'IJKL-MNOP-QRST-VWXY',
                  pairedAt: '2026-12-01T00:00:00.000Z',
                  state: 'reachable',
                },
              ],
            }
          : command.operation === 'dev.peer.list'
            ? {
                items: [
                  {
                    machineId: 'd1',
                    name: 'studio',
                    via: 'direct',
                    state: 'reachable',
                    grant: 'live',
                    install: { kind: 'server', version: '0.158.0' },
                  },
                ],
                observedAt: '2026-12-01T00:00:00.000Z',
              }
            : { items: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime)
  await settle()
  const row = container.querySelector(
    'ul[aria-label="Your machines"] > li[data-machine-id="direct:d1"]'
  )
  expect(row).not.toBeNull()
  expect(
    [...row!.querySelectorAll('[data-slot="badge"]')].map((badge) => badge.textContent)
  ).toEqual(['Direct pair', 'Adea Server v0.158.0'])
  dispose()
})

test('without the local runtime it says so instead of an empty list', async () => {
  const { container, dispose } = mount(undefined)
  await settle()
  expect(container.textContent).toContain('Other machines need the local runtime.')
  dispose()
})

test('lists who can control this computer, revokes one, and shows the machines it controls', async () => {
  const commands: DevCommand[] = []
  let revoked = false
  const grant = {
    id: 'g1',
    peerLabel: 'Laptop',
    peerCode: 'ABCD-1234',
    access: 'full',
    direction: 'both',
    via: 'direct',
    grantedAt: '2026-12-02T10:00:00.000Z',
  }
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      if (command.operation === 'dev.machine.grantRevoke') revoked = true
      const value =
        command.operation === 'dev.machine.grantList'
          ? {
              items: [
                revoked ? { ...grant, revokedAt: '2026-12-02T11:00:00.000Z' } : grant,
                {
                  ...grant,
                  id: 'g2',
                  peerLabel: 'Phone',
                  access: 'view',
                  direction: 'it-controls-this',
                  via: 'account',
                },
              ],
            }
          : command.operation === 'dev.machine.linkList'
            ? {
                items: [
                  {
                    id: 'l1',
                    name: 'nas',
                    via: 'direct',
                    direction: 'both',
                    state: 'reachable',
                    reverse: 'not_listening',
                  },
                ],
              }
            : command.operation === 'dev.machine.grantRevoke'
              ? { ...grant, revokedAt: '2026-12-02T11:00:00.000Z' }
              : { items: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime)
  await settle()
  const section = container.querySelector('[aria-label="Who can control this computer"]')
  expect(section).not.toBeNull()
  expect(section!.textContent).toContain('Laptop')
  // One row per grant, like Your machines: the peer, its access chip, then kind · route · direction.
  expect(section!.textContent).toContain(
    'LaptopCan run workMachine · Paired directly · Both ways · ABCD-1234'
  )
  expect(section!.textContent).toContain('PhoneCan read historyMachine · Through your account')
  expect(section!.querySelectorAll('[data-slot="host-row"]').length).toBe(2)
  const controls = container.querySelector('[aria-label="This computer controls"]')
  expect(controls!.textContent).toContain('nas')
  expect(controls!.textContent).toContain('Run adea serve --listen here')
  const revoke = container.querySelector('button[aria-label="Revoke Laptop"]') as HTMLButtonElement
  revoke.click()
  await settle()
  expect(commands.find((command) => command.operation === 'dev.machine.grantRevoke')?.body).toEqual(
    { id: 'g1' }
  )
  expect(section!.textContent).not.toContain('Laptop')
  expect(section!.textContent).toContain('Phone')
  dispose()
})

test('an SSH machine lists who can use it, Off, View or Full each (adea#313)', async () => {
  const commands: DevCommand[] = []
  const controller = {
    id: 'g1',
    peerLabel: 'Laptop',
    access: 'full',
    direction: 'it-controls-this',
    via: 'account',
    peerKind: 'machine',
    grantedAt: '2026-12-02T10:00:00.000Z',
  }
  const viewer = {
    ...controller,
    id: 'g2',
    peerLabel: 'Phone',
    access: 'view',
    peerKind: 'session',
  }
  let there: Record<string, unknown>[] = [
    {
      ...controller,
      id: 't1',
      target: 'ssh:devbox',
      controllerGrantId: 'g1',
      migrated: true,
    },
  ]
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const body = command.body as Record<string, unknown>
      if (command.operation === 'dev.machine.grantRevoke')
        there = there.filter((grant) => grant.id !== body.id)
      if (command.operation === 'dev.machine.grantSet')
        there = [
          ...there.filter((grant) => grant.controllerGrantId !== body.grantId),
          {
            ...viewer,
            id: 't2',
            access: body.access,
            target: body.target,
            controllerGrantId: body.grantId,
          },
        ]
      const value =
        command.operation === 'dev.machine.grantList'
          ? { items: body.target === 'ssh:devbox' ? there : [controller, viewer] }
          : (there.at(-1) ?? {})
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <SshMachineGrantsSettings runtime={runtime} target="ssh:devbox" machine="devbox" />
      </Loading>
    ),
    container
  )
  await settle()
  const section = container.querySelector('[aria-label="Who can use it"]')
  expect(section).not.toBeNull()
  expect(section!.querySelectorAll('[data-slot="host-row"]').length).toBe(2)
  expect(section!.textContent).toContain('LaptopMachine · Through your account')
  const select = (label: string) =>
    section!.querySelector(`select[aria-label="Access for ${label}"]`) as HTMLSelectElement
  expect(select('Laptop').value).toBe('full')
  expect(select('Phone').value).toBe('off')
  // A controller that only views this computer cannot be given more there.
  expect(
    (select('Phone').querySelector('option[value="full"]') as HTMLOptionElement).disabled
  ).toBe(true)
  select('Phone').value = 'view'
  select('Phone').dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(commands.find((command) => command.operation === 'dev.machine.grantSet')?.body).toEqual({
    grantId: 'g2',
    target: 'ssh:devbox',
    access: 'view',
  })
  expect(select('Phone').value).toBe('view')
  // Off revokes the grant there; the grant on this computer stays.
  select('Laptop').value = 'off'
  select('Laptop').dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(commands.find((command) => command.operation === 'dev.machine.grantRevoke')?.body).toEqual(
    { id: 't1' }
  )
  expect(select('Laptop').value).toBe('off')
  expect(section!.querySelectorAll('[data-slot="host-row"]').length).toBe(2)
  dispose()
  container.remove()
})

test('an SSH machine nothing else controls says only you can use it', async () => {
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value: { items: [] },
      }) as DevReply,
  } as unknown as DevRuntimeService
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => <SshMachineGrantsSettings runtime={runtime} target="ssh:devbox" machine="devbox" />,
    container
  )
  await settle()
  expect(container.textContent).toContain('Only you can use this computer.')
  dispose()
  container.remove()
})

test('Your machines: status, reconnect, revoke and links to a machine’s pages (adea#331)', async () => {
  const commands: DevCommand[] = []
  const opened: Array<[string, string]> = []
  let directState = 'reachable'
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      if (command.operation === 'dev.machine.directRemove') directState = 'revoked'
      const value =
        command.operation === 'dev.machine.list'
          ? {
              items: [
                {
                  name: 'lab',
                  hostname: 'lab',
                  state: 'unreachable',
                  version: '0.1.16',
                  temporary: false,
                },
              ],
            }
          : command.operation === 'dev.machine.directList'
            ? {
                items: [
                  {
                    id: 'd1',
                    name: 'studio',
                    addresses: ['192.168.1.20:3290', '192.168.1.21:3290'],
                    machineCode: '7K2M-9QXA-3HPT-W4DE',
                    sessionCode: 'IJKL-MNOP-QRST-VWXY',
                    pairedAt: '2026-12-01T00:00:00Z',
                    state: directState,
                    connection: {
                      route: {
                        address: '192.168.1.21:3290',
                        roundTripMs: 12,
                        observedAt: '2026-12-01T00:01:00Z',
                        current: true,
                      },
                      lastError: 'outcome_unknown',
                    },
                    direction: 'both',
                  },
                ],
              }
            : command.operation === 'dev.peer.list'
              ? {
                  items: [
                    {
                      machineId: 'account:node-9',
                      name: 'mini',
                      via: 'account',
                      state: 'unreachable',
                      grant: 'live',
                    },
                  ],
                }
              : { items: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime, (id, page) => opened.push([id, page]))
  await settle()
  const list = container.querySelector('ul[aria-label="Your machines"]')!
  const rows = () => [...list.querySelectorAll(':scope > li')]
  expect(rows().map((row) => row.getAttribute('data-machine-id'))).toEqual([
    'local',
    'direct:d1',
    'ssh:lab',
    'device:node-9',
  ])
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (candidate) => candidate.getAttribute('aria-label') === label
    )
  // This computer: ready, its pages, nothing to remove.
  expect(rows()[0]!.textContent).toContain('Ready')
  expect(button('Remove This computer')).toBeUndefined()
  button('Execution on This computer')!.click()
  button('Agents on studio')!.click()
  expect(opened).toEqual([
    ['local', 'execution'],
    ['direct:d1', 'agents'],
  ])
  // The direction chosen when it was added is shown.
  expect(rows()[1]!.textContent).toContain('Both ways')
  expect(rows()[1]!.textContent).toContain('Verified route 192.168.1.21:3290 (12 ms)')
  expect(rows()[1]!.textContent).toContain('Last command outcome unknown')
  // Offline machines reconnect on their own route.
  expect(rows()[2]!.textContent).toContain('Offline')
  button('Reconnect lab')!.click()
  await settle()
  expect(commands.some((command) => command.operation === 'dev.machine.reconnect')).toBe(true)
  button('Reconnect mini')!.click()
  await settle()
  expect(
    commands.some(
      (command) =>
        command.operation === 'dev.peer.list' &&
        (command.body as { refresh?: boolean }).refresh === true
    )
  ).toBe(true)
  // Revoking a direct pairing revokes it and the row says so.
  button('Revoke studio')!.click()
  await settle()
  expect(commands.some((command) => command.operation === 'dev.machine.directRemove')).toBe(true)
  await settle()
  const studio = rows().find((row) => row.getAttribute('data-machine-id') === 'direct:d1')!
  expect(studio.textContent).toContain('Revoked')
  expect(button('Agents on studio')).toBeUndefined()
  dispose()
})
