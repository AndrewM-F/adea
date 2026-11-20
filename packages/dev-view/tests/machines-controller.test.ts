// The Machines section's flow, without a DOM: a host key is shown before it is
// trusted and exactly that fingerprint is what gets trusted; Core is installed
// on a machine only after the person says so; a failure is a local message.
import { describe, expect, test } from 'bun:test'
import { createRoot, flush } from 'solid-js'

import type { DevCommand, DevReply, Machine, MachineRoot, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import type { DevUtilityContext } from '../src/utility-context'
import { createMachinesController } from '../src/machines/machines-controller'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const FINGERPRINT = 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

type World = {
  machines: Machine[]
  roots: MachineRoot[]
  /** Core is missing on the machine until an add carries install. */
  coreMissing: boolean
  trusted: string[]
  failing: Set<string>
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
        case 'dev.machine.trustHostKey':
          world.trusted.push(String(body.fingerprint))
          return ok(body)
        case 'dev.machine.add': {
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
})
