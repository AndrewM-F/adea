// The Machines section's flow, without a DOM: a host key is shown before it is
// trusted and exactly that fingerprint is what gets trusted; Core is installed
// on a machine only after the person says so; a failure is a local message.
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createRoot, flush } from 'solid-js'

import type {
  AskpassPrompt,
  DevCommand,
  DevReply,
  DirectMachine,
  Machine,
  MachineRoot,
  NearbyMachine,
  NearbyMachines,
  Scope,
} from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import type { DevUtilityContext } from '../src/utility-context'
import {
  createMachinesController,
  isPairCode,
  isPairInvite,
  machineNameFor,
  nearbyInvite,
  pairNameFor,
  parseMachineInput,
} from '../src/machines/machines-controller'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const FINGERPRINT = 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
const settle = () => pause(5)

type World = {
  machines: Machine[]
  roots: MachineRoot[]
  /** Core is missing on the machine until an add carries install. */
  coreMissing: boolean
  trusted: string[]
  /** Hosts the person's own known_hosts already trusts. */
  knownToYou: string[]
  /** Hosts whose add fails. */
  unreachable?: string[]
  failing: Set<string>
  /** Machines paired directly; the code that pairs is `RIGHT-CODE`. */
  direct?: DirectMachine[]
  described?: Record<string, unknown>[]
  /** Questions ssh is waiting on, and what each was answered with (`null` for a cancel). */
  prompts?: AskpassPrompt[]
  answers?: Record<string, string | null>
  /** The code a pairing takes (`RIGHT-CODE` unless set), and the machine code that answers. */
  pairCode?: string
  answeringCode?: string
  nearby?: NearbyMachines
}

function fakeRuntime(world: World) {
  const commands: DevCommand[] = []
  const runtime: DevRuntimeService = {
    state: () => ({ status: 'ready' }) as ReturnType<DevRuntimeService['state']>,
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    execute: async (command): Promise<DevReply> => {
      commands.push(command)
      const base = {
        schemaVersion: 1 as const,
        operation: command.operation,
        requestId: command.requestId,
      }
      const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
      const refuse = (code: string, message: string) =>
        ({ ...base, ok: false, error: { code, retryable: false, message } }) as DevReply
      if (world.failing.has(command.operation)) return refuse('remote_unavailable', 'it is down')
      const body = command.body as Record<string, unknown>
      switch (command.operation) {
        case 'dev.machine.list':
          return ok({ items: world.machines, observedAt: '2026-11-01T00:00:00Z' })
        case 'dev.machine.roots':
          return ok({ items: world.roots, observedAt: '2026-11-01T00:00:00Z' })
        case 'dev.machine.scanHostKeys':
          return ok({
            items: [
              {
                host: body.host,
                port: body.port ?? 22,
                keyType: 'ssh-ed25519',
                fingerprint: FINGERPRINT,
              },
            ],
            observedAt: '2026-11-01T00:00:00Z',
          })
        case 'dev.machine.sshHosts':
          return ok({
            items: [
              { alias: 'devbox', hostname: '10.0.0.4', port: 22, user: 'dev', known: true },
              { alias: 'gpu', hostname: 'gpu.internal', port: 2222, known: false },
            ],
            observedAt: '2026-11-01T00:00:00Z',
          })
        case 'dev.machine.trustKnownHost': {
          if (!world.knownToYou.includes(String(body.host)))
            return refuse('remote_host_untrusted', 'your known_hosts holds no key for it')
          world.trusted.push(FINGERPRINT)
          const offer = {
            host: body.host,
            port: 22,
            keyType: 'ssh-ed25519',
            fingerprint: FINGERPRINT,
          }
          return ok({ items: [offer], observedAt: '2026-11-01T00:00:00Z' })
        }
        case 'dev.machine.trustHostKey':
          world.trusted.push(String(body.fingerprint))
          return ok(body)
        case 'dev.machine.add': {
          if (world.unreachable?.includes(String(body.host)))
            return refuse('remote_unavailable', 'no answer')
          if (!world.trusted.includes(FINGERPRINT))
            return refuse('remote_host_untrusted', 'host key not trusted')
          if (world.coreMissing && body.install !== true)
            return refuse('capability_unavailable', 'Herdr Core is not installed on lab.')
          world.coreMissing = false
          const machine: Machine = {
            name: String(body.name),
            hostname: String(body.host),
            state: 'connected',
            version: '0.1.16',
            temporary: false,
          }
          world.machines.push(machine)
          return ok(machine)
        }
        case 'dev.machine.rootAdd': {
          const root: MachineRoot = {
            id: 'root-1',
            machine: String(body.machine),
            path: String(body.path),
            label: String(body.label ?? body.path),
            addedAt: '2026-11-01T00:00:00Z',
            runtimeSessionId: '5a1f0000-0000-4000-8000-000000000001',
          }
          world.roots.push(root)
          return ok(root)
        }
        case 'dev.machine.gitStatus':
          return ok({ branch: 'main', entries: [] })
        case 'dev.machine.remove': {
          const gone = world.machines.find((machine) => machine.name === body.name)
          world.machines = world.machines.filter((machine) => machine.name !== body.name)
          return ok(gone)
        }
        case 'dev.machine.askpassList':
          return ok({ items: world.prompts ?? [], observedAt: '2026-11-01T00:00:00Z' })
        case 'dev.machine.askpassAnswer': {
          const found = (world.prompts ?? []).find((prompt) => prompt.id === body.id)
          if (!found) return refuse('not_found', 'that question is no longer waiting')
          world.prompts = (world.prompts ?? []).filter((prompt) => prompt.id !== body.id)
          world.answers = { ...world.answers, [found.id]: (body.secret as string) ?? null }
          return ok(found)
        }
        case 'dev.machine.directList':
          return ok({ items: world.direct ?? [], observedAt: '2026-11-01T00:00:00Z' })
        case 'dev.machine.directPair': {
          if (!String(body.invite).startsWith(`adea-pair:${world.pairCode ?? 'RIGHT-CODE'}@`))
            return refuse('permission_denied', 'the code is wrong or has expired')
          const machine: DirectMachine = {
            id: `direct-${(world.direct ?? []).length + 1}`,
            name: String(body.name),
            addresses: [String(body.invite).split('@')[1]!],
            machineCode: world.answeringCode ?? 'ABCD-EFGH',
            sessionCode: 'IJKL-MNOP',
            pairedAt: '2026-11-01T00:00:00Z',
            state: 'reachable',
          }
          world.direct = [...(world.direct ?? []), machine]
          return ok(machine)
        }
        case 'dev.machine.directCheck': {
          const found = (world.direct ?? []).find((machine) => machine.id === body.id)
          if (!found) return refuse('not_found', 'no paired machine has that id')
          const checked = { ...found, state: 'revoked' as const }
          world.direct = (world.direct ?? []).map((machine) =>
            machine.id === found.id ? checked : machine
          )
          return ok(checked)
        }
        case 'dev.machine.directUse': {
          world.direct = (world.direct ?? []).map((machine) => {
            const { runsAgents: _runsAgents, ...rest } = machine
            return machine.id === body.id ? { ...rest, runsAgents: true } : rest
          })
          return ok({ items: world.direct, observedAt: '2026-11-01T00:00:00Z' })
        }
        case 'dev.machine.describe':
          world.described = [...(world.described ?? []), body]
          return ok({
            ...(body.nickname !== undefined ? { nickname: body.nickname } : {}),
            ...(body.kind !== undefined ? { kind: body.kind } : {}),
          })
        case 'dev.machine.directRemove': {
          const found = (world.direct ?? []).find((machine) => machine.id === body.id)
          world.direct = (world.direct ?? []).filter((machine) => machine.id !== body.id)
          return found ? ok(found) : refuse('not_found', 'no paired machine has that id')
        }
        case 'dev.peer.list':
          return ok({ items: [], observedAt: '2026-11-01T00:00:00Z' })
        case 'dev.machine.nearby':
          return ok(world.nearby ?? { status: 'on', items: [], observedAt: '2026-11-01T00:00:00Z' })
        default:
          throw new Error(`unexpected operation ${command.operation}`)
      }
    },
  }
  return { runtime, commands }
}

function context(runtime: DevRuntimeService): () => DevUtilityContext {
  return () => ({ view: 'dev', runtime, scope: SCOPE, revision: 1 })
}

const world = (overrides: Partial<World> = {}): World => ({
  machines: [],
  roots: [],
  coreMissing: false,
  trusted: [],
  knownToYou: [],
  failing: new Set(),
  ...overrides,
})

async function withController(
  state: World,
  run: (
    controller: ReturnType<typeof createMachinesController>,
    commands: DevCommand[]
  ) => Promise<void>
) {
  const { runtime, commands } = fakeRuntime(state)
  await createRoot(async (dispose) => {
    try {
      const controller = createMachinesController(context(runtime))
      await settle()
      await run(controller, commands)
    } finally {
      dispose()
    }
  })
}

const operations = (commands: DevCommand[]) => commands.map((command) => command.operation)
const DRAFT = { name: 'lab', host: 'lab.example', user: 'dev' }

describe('adding a machine', () => {
  test('shows the fingerprint first; nothing is trusted or added until the person approves it', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.startAdd(DRAFT)
      await settle()
      const step = controller.add()
      expect(step.step).toBe('confirm')
      expect(operations(commands)).toContain('dev.machine.scanHostKeys')
      expect(operations(commands)).not.toContain('dev.machine.trustHostKey')
      expect(operations(commands)).not.toContain('dev.machine.add')
      if (step.step !== 'confirm') throw new Error('unreachable')
      expect(step.offers[0]?.fingerprint).toBe(FINGERPRINT)
    })
  })

  test('approving trusts exactly the shown fingerprint, then adds the machine', async () => {
    const state = world()
    await withController(state, async (controller, commands) => {
      await controller.startAdd(DRAFT)
      const step = controller.add()
      if (step.step !== 'confirm') throw new Error('expected the confirm step')
      await controller.approveHostKey(step.draft, step.offers[0]!)
      await settle()
      const trust = commands.find((command) => command.operation === 'dev.machine.trustHostKey')
      expect(trust?.body).toMatchObject({ host: 'lab.example', port: 22, fingerprint: FINGERPRINT })
      expect(operations(commands).indexOf('dev.machine.trustHostKey')).toBeLessThan(
        operations(commands).indexOf('dev.machine.add')
      )
      expect(controller.add().step).toBe('idle')
      expect(controller.machines().map((machine) => machine.name)).toEqual(['lab'])
    })
  })

  test('a machine without Core asks before installing, and installs only on consent', async () => {
    const state = world({ coreMissing: true })
    await withController(state, async (controller, commands) => {
      await controller.startAdd(DRAFT)
      const step = controller.add()
      if (step.step !== 'confirm') throw new Error('expected the confirm step')
      await controller.approveHostKey(step.draft, step.offers[0]!)
      await settle()
      const asked = controller.add()
      expect(asked.step).toBe('install')
      // The line names the host, never the ssh command Core ran (adea#341).
      if (asked.step === 'install')
        expect(asked.why).toBe(`Herdr Core isn't installed on ${DRAFT.host}.`)
      expect(controller.machines()).toEqual([])
      const adds = commands.filter((command) => command.operation === 'dev.machine.add')
      expect(
        adds.every((command) => (command.body as { install?: boolean }).install !== true)
      ).toBe(true)

      await controller.installAndAdd(DRAFT)
      await settle()
      const last = commands.filter((command) => command.operation === 'dev.machine.add').at(-1)
      expect(last?.body).toMatchObject({ install: true })
      expect(controller.add().step).toBe('idle')
      expect(controller.machines().map((machine) => machine.name)).toEqual(['lab'])
    })
  })

  test('declining at the fingerprint leaves nothing trusted', async () => {
    const state = world()
    await withController(state, async (controller, commands) => {
      await controller.startAdd(DRAFT)
      controller.cancelAdd()
      flush()
      expect(controller.add().step).toBe('idle')
      expect(state.trusted).toEqual([])
      expect(operations(commands)).not.toContain('dev.machine.add')
    })
  })

  test('an unreachable machine is a local message, not a thrown error', async () => {
    const state = world({ failing: new Set(['dev.machine.scanHostKeys']) })
    await withController(state, async (controller) => {
      await controller.startAdd(DRAFT)
      await settle()
      expect(controller.add().step).toBe('idle')
      expect(controller.actionError()).toBe('it is down')
    })
  })
})

describe('adding from the SSH config', () => {
  test('a host the person already trusts is added at once, with no fingerprint to approve', async () => {
    const state = world({ knownToYou: ['devbox'] })
    await withController(state, async (controller, commands) => {
      await controller.startAdd({ name: 'devbox', host: 'devbox' })
      await settle()
      expect(operations(commands)).not.toContain('dev.machine.scanHostKeys')
      expect(operations(commands)).not.toContain('dev.machine.trustHostKey')
      const add = commands.find((command) => command.operation === 'dev.machine.add')
      // Only the alias goes: the SSH config supplies user, port and key.
      expect(add?.body).toEqual({ name: 'devbox', host: 'devbox' })
      expect(controller.add().step).toBe('idle')
      expect(controller.machines().map((machine) => machine.name)).toEqual(['devbox'])
    })
  })

  test('a host the person never trusted falls back to showing its fingerprint', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.startAdd({ name: 'gpu', host: 'gpu' })
      await settle()
      // The list and roots refresh after each action can land in between, so only the add flow's
      // own operations are compared, in order.
      const flow = operations(commands).filter(
        (operation) =>
          operation === 'dev.machine.trustKnownHost' || operation === 'dev.machine.scanHostKeys'
      )
      expect(flow).toEqual(['dev.machine.trustKnownHost', 'dev.machine.scanHostKeys'])
      expect(controller.add().step).toBe('confirm')
      expect(controller.actionError()).toBeUndefined()
    })
  })

  test('the config hosts are read when asked for, to suggest', async () => {
    await withController(world(), async (controller) => {
      expect(controller.configHosts()).toEqual([])
      await controller.loadConfigHosts()
      flush()
      expect(controller.configHosts().map((host) => host.alias)).toEqual(['devbox', 'gpu'])
    })
  })
})

describe('Add all, nicknames and directions', () => {
  test('adds each host in turn; a host that needs its fingerprint waits for the person', async () => {
    const state = world({ knownToYou: ['devbox', 'build'] })
    await withController(state, async (controller, commands) => {
      await controller.addAll([
        { name: 'devbox', host: 'devbox', nickname: 'devbox', direction: 'this-controls-it' },
        { name: 'gpu', host: 'gpu', nickname: 'gpu', direction: 'this-controls-it' },
        { name: 'build', host: 'build', nickname: 'build', direction: 'this-controls-it' },
      ])
      for (let index = 0; index < 4; index += 1) await settle()
      // devbox is trusted and added; gpu stops at its fingerprint, and build waits behind it.
      expect(controller.add().step).toBe('confirm')
      const added = () =>
        commands
          .filter((command) => command.operation === 'dev.machine.add')
          .map((command) => command.body)
      expect(added()).toEqual([
        { name: 'devbox', host: 'devbox', nickname: 'devbox', direction: 'this-controls-it' },
      ])
      // Cancel at the fingerprint stops the rest.
      controller.cancelAdd()
      for (let index = 0; index < 4; index += 1) await settle()
      expect(added()).toHaveLength(1)
      expect(controller.add().step).toBe('idle')
    })
  })

  test('a host that cannot be added is named once the others are done', async () => {
    const state = world({ knownToYou: ['devbox', 'gone', 'lost'], unreachable: ['gone', 'lost'] })
    await withController(state, async (controller) => {
      await controller.addAll([
        { name: 'gone', host: 'gone', nickname: 'Gone' },
        { name: 'devbox', host: 'devbox' },
      ])
      for (let index = 0; index < 4; index += 1) await settle()
      expect(controller.machines().map((machine) => machine.name)).toContain('devbox')
      expect(controller.actionError()).toBe("Couldn't add Gone.")
      await controller.addAll([
        { name: 'gone', host: 'gone', nickname: 'Gone' },
        { name: 'lost', host: 'lost' },
      ])
      for (let index = 0; index < 4; index += 1) await settle()
      expect(controller.actionError()).toBe("Couldn't add Gone, lost.")
      // One host on its own keeps the reason it gave.
      await controller.startAdd({ name: 'gone', host: 'gone' })
      expect(controller.actionError()).toBe('no answer')
    })
  })

  test('a nickname or kind is set through dev.machine.describe', async () => {
    const state = world()
    await withController(state, async (controller) => {
      await controller.describe([{ name: 'lab' }], { nickname: 'Lab', kind: 'server' })
      await controller.describe([{ directId: 'direct-1' }], { kind: 'laptop' })
      expect(state.described).toEqual([
        { name: 'lab', nickname: 'Lab', kind: 'server' },
        { directId: 'direct-1', kind: 'laptop' },
      ])
    })
  })

  test('a pairing carries the chosen direction and kind', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.pairDirect('adea-pair:RIGHT-CODE@100.88.1.2:3290', 'nas', {
        direction: 'both',
        kind: 'desktop',
      })
      expect(
        commands.find((command) => command.operation === 'dev.machine.directPair')?.body
      ).toEqual({
        invite: 'adea-pair:RIGHT-CODE@100.88.1.2:3290',
        name: 'nas',
        direction: 'both',
        kind: 'desktop',
      })
    })
  })
})

describe('reading what was typed', () => {
  test('one field takes an alias, user@host and host:port; the name follows the host', () => {
    expect(parseMachineInput({ host: 'devbox' })).toEqual({ name: 'devbox', host: 'devbox' })
    expect(parseMachineInput({ host: 'ops@gpu.example.com:2222' })).toEqual({
      name: 'gpu',
      host: 'gpu.example.com',
      user: 'ops',
      port: 2222,
    })
    expect(parseMachineInput({ host: '10.0.0.4' })?.name).toBe('10-0-0-4')
    expect(parseMachineInput({ host: 'fe80::1' })).toEqual({ name: 'fe80-1', host: 'fe80::1' })
    // The fields under More win over what the host field implied.
    expect(
      parseMachineInput({ host: 'me@box:22', user: 'root', port: '2200', name: 'lab' })
    ).toEqual({
      name: 'lab',
      host: 'box',
      user: 'root',
      port: 2200,
    })
  })

  test('a taken name gets a number; nonsense is refused', () => {
    expect(machineNameFor('devbox', ['devbox', 'devbox-2'])).toBe('devbox-3')
    expect(machineNameFor('My.Box')).toBe('my')
    expect(parseMachineInput({ host: '' })).toBeUndefined()
    expect(parseMachineInput({ host: 'box', port: '70000' })).toBeUndefined()
    expect(parseMachineInput({ host: 'box', name: 'Bad Name' })).toBeUndefined()
  })
})

describe('approved folders', () => {
  test('allowing a folder and reading its git state go through typed operations', async () => {
    const state = world({
      machines: [
        { name: 'lab', hostname: 'lab', state: 'connected', version: '0.1.16', temporary: false },
      ],
    })
    await withController(state, async (controller, commands) => {
      await controller.addRoot('lab', '/home/dev/app')
      await settle()
      expect(controller.roots().map((root) => root.path)).toEqual(['/home/dev/app'])
      await controller.checkGit('root-1')
      expect(controller.gitStatus('root-1')).toEqual({ branch: 'main', entries: [] })
      expect(operations(commands)).toContain('dev.machine.gitStatus')
    })
  })

  test('a failed read of the machines says so and keeps the pane usable', async () => {
    const state = world({ failing: new Set(['dev.machine.list']) })
    await withController(state, async (controller) => {
      expect(controller.readError()).toBe('it is down')
      expect(controller.machines()).toEqual([])
    })
  })

  test('a failed read of folders or paired machines says so and keeps the ones shown', async () => {
    const state = world()
    await withController(state, async (controller) => {
      await controller.pairDirect('adea-pair:RIGHT-CODE@100.88.1.2:3290', 'nas')
      await controller.addRoot('lab', '/srv/app')
      await settle()
      const folders = controller.roots()
      expect(folders).toHaveLength(1)
      expect(controller.readError()).toBeUndefined()
      for (const operation of ['dev.machine.directList', 'dev.machine.roots']) {
        state.failing.add(operation)
        controller.reload()
        await settle()
        expect(controller.readError()).toBe('it is down')
        expect(controller.direct().map((machine) => machine.name)).toEqual(['nas'])
        expect(controller.roots()).toEqual(folders)
        state.failing.clear()
        controller.reload()
        await settle()
        expect(controller.readError()).toBeUndefined()
      }
    })
  })
})

const question = (id: string, kind: AskpassPrompt['kind']): AskpassPrompt => ({
  id,
  machine: 'lab',
  kind,
  prompt: kind === 'password' ? "dev@lab's password:" : "Enter passphrase for key '/k':",
  askedAt: '2026-11-01T00:00:00Z',
})

describe('password and passphrase questions', () => {
  test('are listed, answered or cancelled, and a question that ended needs no notice', async () => {
    const state = world({ prompts: [question('q1', 'password'), question('q2', 'passphrase')] })
    await withController(state, async (controller, commands) => {
      await controller.loadPrompts()
      flush()
      expect(controller.prompts().map((prompt) => prompt.id)).toEqual(['q1', 'q2'])
      await controller.answerPrompt('q1', 'hunter2')
      await controller.answerPrompt('q2', undefined)
      expect(state.answers).toEqual({ q1: 'hunter2', q2: null })
      await settle()
      flush()
      expect(controller.prompts()).toEqual([])
      const sent = commands
        .filter((command) => command.operation === 'dev.machine.askpassAnswer')
        .map((command) => command.body)
      expect(sent).toEqual([{ id: 'q1', secret: 'hunter2' }, { id: 'q2' }])
      // Already gone on the shell side (timed out): nothing to tell the person.
      await controller.answerPrompt('q1', 'again')
      expect(controller.actionError()).toBeUndefined()
    })
  })

  test('can be answered while the add that waits on them is still running', async () => {
    const state = world({ knownToYou: ['lab.example'], prompts: [question('q1', 'password')] })
    await withController(state, async (controller) => {
      const adding = controller.startAdd(DRAFT)
      await controller.answerPrompt('q1', 'pw')
      await adding
      expect(state.answers).toEqual({ q1: 'pw' })
      expect(controller.machines().map((machine) => machine.name)).toEqual(['lab'])
    })
  })
})

describe('pairing a machine directly', () => {
  test('the add field takes the line adea pair prints, named after its first address', () => {
    expect(isPairInvite('  adea-pair:ABCDE-FGHJK@100.88.1.2:3290')).toBe(true)
    expect(isPairInvite('devbox')).toBe(false)
    expect(pairNameFor('adea-pair:ABCDE-FGHJK@100.88.1.2:3290,192.168.1.4:3290')).toBe('100-88-1-2')
    expect(pairNameFor('adea-pair:ABCDE-FGHJK@[fd7a:115c::2]:3290')).toBe('fd7a-115c-2')
    expect(pairNameFor('adea-pair:ABCDE-FGHJK@100.88.1.2:3290', ['100-88-1-2'])).toBe(
      '100-88-1-2-2'
    )
  })

  test('pairs, lists, checks and removes; a wrong code is a local message', async () => {
    const state = world()
    await withController(state, async (controller, commands) => {
      await controller.pairDirect('adea-pair:WRONG-CODE@100.88.1.2:3290', 'nas')
      await settle()
      expect(controller.actionError()).toBe('the code is wrong or has expired')
      expect(controller.add().step).toBe('idle')
      expect(controller.direct()).toEqual([])

      await controller.pairDirect('adea-pair:RIGHT-CODE@100.88.1.2:3290', 'nas')
      await settle()
      expect(controller.direct().map((machine) => machine.name)).toEqual(['nas'])
      const pair = commands
        .filter((command) => command.operation === 'dev.machine.directPair')
        .at(-1)
      expect(pair?.body).toEqual({ invite: 'adea-pair:RIGHT-CODE@100.88.1.2:3290', name: 'nas' })

      await controller.useDirect('direct-1')
      await settle()
      expect(controller.direct()[0]?.runsAgents).toBe(true)
      await controller.useDirect(undefined)
      await settle()
      expect(controller.direct()[0]?.runsAgents).toBeUndefined()
      expect(
        commands
          .filter((command) => command.operation === 'dev.machine.directUse')
          .map((c) => c.body)
      ).toEqual([{ id: 'direct-1' }, {}])

      await controller.checkDirect('direct-1')
      await settle()
      expect(controller.direct()[0]?.state).toBe('revoked')

      await controller.removeDirect('direct-1')
      await settle()
      expect(controller.direct()).toEqual([])
    })
  })
})

describe('pairing a machine seen nearby (adea#331)', () => {
  const STUDIO: NearbyMachine = {
    id: 'lan:7K2M-9QXA-3HPT-W4DE',
    label: 'studio',
    machineCode: '7K2M-9QXA-3HPT-W4DE',
    addresses: ['192.168.1.20:3290', '192.168.1.21:3290'],
    seenAt: '2026-12-06T00:00:00.000Z',
  }

  test('the pairing line is the code typed here and the routes the machine advertised', () => {
    expect(isPairCode('abcde-fghjk')).toBe(true)
    expect(isPairCode('ABCDE FGHJK')).toBe(true)
    expect(isPairCode('ABCD')).toBe(false)
    expect(nearbyInvite(STUDIO, ' abcde-fghjk ')).toBe(
      'adea-pair:ABCDE-FGHJK@192.168.1.20:3290,192.168.1.21:3290'
    )
  })

  test('seeing a machine trusts nothing: without its code nothing is sent', async () => {
    await withController(world(), async (controller, commands) => {
      expect(await controller.pairNearby(STUDIO, '', 'studio')).toBeUndefined()
      expect(controller.actionError()).toBe('Type the code shown on that machine.')
      expect(operations(commands)).not.toContain('dev.machine.directPair')
    })
  })

  test('a wrong code pairs nothing', async () => {
    const state = world({ pairCode: 'ABCDE-FGHJK', answeringCode: STUDIO.machineCode })
    await withController(state, async (controller) => {
      expect(await controller.pairNearby(STUDIO, 'ZZZZZ-ZZZZZ', 'studio')).toBeUndefined()
      await settle()
      expect(controller.direct()).toEqual([])
    })
  })

  test('the right code pairs, and the machine must hold the key it advertised', async () => {
    const state = world({ pairCode: 'ABCDE-FGHJK', answeringCode: STUDIO.machineCode })
    await withController(state, async (controller, commands) => {
      const paired = await controller.pairNearby(STUDIO, 'abcde-fghjk', 'studio', {
        direction: 'both',
      })
      await settle()
      expect(paired?.machineCode).toBe(STUDIO.machineCode)
      expect(controller.direct().map((machine) => machine.name)).toEqual(['studio'])
      expect(
        commands.find((command) => command.operation === 'dev.machine.directPair')?.body
      ).toEqual({
        invite: 'adea-pair:ABCDE-FGHJK@192.168.1.20:3290,192.168.1.21:3290',
        name: 'studio',
        direction: 'both',
      })
    })
  })

  test('a machine that answers with another key is unpaired at once', async () => {
    // Someone else on the LAN advertised studio's routes, and knew a code: not the machine picked.
    const state = world({ pairCode: 'ABCDE-FGHJK', answeringCode: 'AAAA-BBBB-CCCC-DDDD' })
    await withController(state, async (controller, commands) => {
      expect(await controller.pairNearby(STUDIO, 'ABCDE-FGHJK', 'studio')).toBeUndefined()
      await settle()
      expect(controller.actionError()).toBe(
        'The machine that answered is not studio. Nothing was added.'
      )
      expect(operations(commands)).toContain('dev.machine.directRemove')
      expect(controller.direct()).toEqual([])
    })
  })

  test('nearby machines are read only while something watches, and an unavailable network says so', async () => {
    const state = world({
      nearby: {
        status: 'unavailable',
        reason: 'This network does not allow local discovery.',
        items: [],
        observedAt: '2026-12-06T00:00:00.000Z',
      },
    })
    await withController(state, async (controller, commands) => {
      expect(operations(commands)).not.toContain('dev.machine.nearby')
      const stop = controller.watchNearby()
      await settle()
      expect(controller.nearby()?.status).toBe('unavailable')
      expect(controller.nearby()?.reason).toBe('This network does not allow local discovery.')
      stop()
      const reads = operations(commands).filter((op) => op === 'dev.machine.nearby').length
      await pause(3_200)
      expect(operations(commands).filter((op) => op === 'dev.machine.nearby')).toHaveLength(reads)
    })
  })
})
