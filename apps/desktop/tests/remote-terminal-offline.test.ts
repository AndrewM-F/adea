// adea#341 and adea#342, with a fake Core and fake machines: no binary, no ssh, no machine.
//
// #342: keystrokes typed while a terminal on an SSH machine is still attaching (a pane that just
// opened, or one that reattached) went out on a second, silent Core attach while the viewer's
// attach was in flight; later keystrokes then went out on the viewer once it was up, so the
// program saw them out of order (fragments, a lost Enter). They now wait for the opening viewer
// and reach Core one after another, in the order typed.
//
// #341: a machine operation that failed while the machine was offline passed Core's error through
// untyped, and the channel reported it as "command frame was malformed" (invalid_state). It is now
// the offline line Settings uses.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevError, Scope } from '../../../packages/types/src/dev-runtime'
import {
  machineOfflineRefusal,
  machineRefusal,
  registerMachinesRuntime,
} from '../shell/src/dev-runtime/machines/register'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import type { CoreHost, CoreTerminal } from '../shell/src/herdr-core'
import { CoreError } from '../shell/src/herdr-core/connection'
import type { MachineRoots } from '../shell/src/herdr-core/machine-roots'
import { MachineError, type Machines } from '../shell/src/herdr-core/machines'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const NAME = 'a'.repeat(32)
const TERMINAL_ID = `${NAME.slice(0, 8)}-${NAME.slice(8, 12)}-${NAME.slice(12, 16)}-${NAME.slice(16, 20)}-${NAME.slice(20)}`

function remoteTerminal(): CoreTerminal {
  return {
    address: 'vm103/t7',
    argv: [],
    cols: 80,
    rows: 24,
    cwd: '/srv/project',
    created_ms: 1_000,
    keep: true,
    labels: {
      'adea.account': scope.accountId,
      'adea.workspace': scope.workspaceId,
      'adea.node': scope.runtimeNodeId,
      'adea.session': 'location-session',
      'adea.worktree': 'root',
      'adea.process': 'process-a',
      'adea.generation': '1',
      'adea.pid': '42',
    },
    name: NAME,
    pid: 42,
    reported: false,
    state: 'live',
    title: '',
    turn: 0,
  }
}

/** A Core whose attaches answer only when the test lets them, as over a slow SSH link. */
function slowCore() {
  const mirror = new Map([['vm103/t7', remoteTerminal()]])
  /** What reached Core, per attach channel, in the order it arrived. */
  const wire: { channel: number; text: string }[] = []
  const attaches: { channel: number; release: () => void }[] = []
  let nextChannel = 1
  const connection = {
    request: async () => ({}),
    attach: (_params: unknown, handlers: { onClose: (close: { reason: string }) => void }) => {
      const channel = nextChannel++
      return new Promise((resolve) => {
        attaches.push({
          channel,
          release: () =>
            resolve({
              stream: {
                channel,
                write: (bytes: Uint8Array) =>
                  wire.push({ channel, text: new TextDecoder().decode(bytes) }),
                resize: () => undefined,
                credit: () => undefined,
                detach: () => handlers.onClose({ reason: 'detached' }),
              },
              terminal: remoteTerminal(),
            }),
        })
      })
    },
  }
  const core = {
    state: () => ({ status: 'ready' }),
    ready: Promise.resolve(),
    connection: () => connection,
    terminals: () => mirror,
    onEvent: () => () => undefined,
    onTerminals: () => () => undefined,
    onState: () => () => undefined,
    close: () => undefined,
  } as unknown as CoreHost
  return { core, wire, attaches }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const bytes = (text: string) => new TextEncoder().encode(text)
const viewer = { onData: () => undefined, onClose: () => undefined }

describe('typing into a terminal on a machine that is still attaching (adea#342)', () => {
  test('keystrokes typed before the pane is attached reach the program in order, on its viewer', async () => {
    const { core, wire, attaches } = slowCore()
    const backend = createTerminalBackend({ core, scope })
    // The pane opens: its viewer attach is in flight for a while.
    const attaching = backend.attach(TERMINAL_ID, viewer)
    const typed = ['l', 's', ' ', '-', 'l', 'a', '\r'].map((key) =>
      backend.write(TERMINAL_ID, bytes(key))
    )
    await settle()
    // Nothing went out on a second attach while the viewer was opening.
    expect(attaches).toHaveLength(1)
    expect(wire).toEqual([])
    attaches[0]!.release()
    await attaching
    await Promise.all(typed)
    await backend.write(TERMINAL_ID, bytes('pwd\r'))
    expect(wire.map((entry) => entry.text).join('')).toBe('ls -la\rpwd\r')
    expect(new Set(wire.map((entry) => entry.channel))).toEqual(new Set([attaches[0]!.channel]))
    backend.dispose()
  })

  test('after a reattach, input waits for the new viewer instead of overtaking it', async () => {
    const { core, wire, attaches } = slowCore()
    const backend = createTerminalBackend({ core, scope })
    const first = backend.attach(TERMINAL_ID, viewer)
    attaches[0]!.release()
    ;(await first).detach()
    // The pane reattaches; keys typed meanwhile wait for it.
    const second = backend.attach(TERMINAL_ID, viewer)
    const typed = [backend.write(TERMINAL_ID, bytes('ec')), backend.write(TERMINAL_ID, bytes('ho'))]
    await settle()
    expect(attaches).toHaveLength(2)
    attaches[1]!.release()
    await second
    await Promise.all(typed)
    await backend.write(TERMINAL_ID, bytes(' ok\r'))
    expect(wire.map((entry) => entry.text).join('')).toBe('echo ok\r')
    expect(wire.every((entry) => entry.channel === attaches[1]!.channel)).toBe(true)
    backend.dispose()
  })

  test('with no pane at all, a silent writer still delivers, in order', async () => {
    const { core, wire, attaches } = slowCore()
    const backend = createTerminalBackend({ core, scope })
    const typed = [backend.write(TERMINAL_ID, bytes('a')), backend.write(TERMINAL_ID, bytes('b'))]
    await settle()
    expect(attaches).toHaveLength(1)
    attaches[0]!.release()
    await Promise.all(typed)
    expect(wire.map((entry) => entry.text).join('')).toBe('ab')
    backend.dispose()
  })

  test('a viewer attach that fails does not lose or reorder what was typed meanwhile', async () => {
    const { core, wire, attaches } = slowCore()
    const failing = core.connection() as unknown as { attach: (...args: unknown[]) => unknown }
    const realAttach = failing.attach
    let calls = 0
    failing.attach = (...args: unknown[]) => {
      calls += 1
      if (calls === 1) return Promise.reject(new CoreError('unavailable', 'the machine dropped'))
      return realAttach(...args)
    }
    const backend = createTerminalBackend({ core, scope })
    await expect(backend.attach(TERMINAL_ID, viewer)).rejects.toThrow('the machine dropped')
    const typed = [backend.write(TERMINAL_ID, bytes('x')), backend.write(TERMINAL_ID, bytes('y'))]
    await settle()
    attaches[0]!.release()
    await Promise.all(typed)
    expect(wire.map((entry) => entry.text).join('')).toBe('xy')
    backend.dispose()
  })
})

function fakeMachines(state: 'connected' | 'unreachable', failure: unknown): Machines {
  return {
    list: async () => [
      { name: 'vm103', hostname: 'vm103', state, version: '0.1.16', temporary: false },
    ],
    harnesses: async () => {
      throw failure
    },
  } as unknown as Machines
}

function registered(machines: Machines, roots: Partial<MachineRoots> = {}) {
  const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  registerMachinesRuntime({
    authority: {
      registerCommandProvider: (
        operation: string,
        handler: (command: DevCommand) => Promise<unknown>
      ) => providers.set(operation, handler),
    } as never,
    scope,
    machines,
    roots: { roots: () => [], ...roots } as unknown as MachineRoots,
    meta: { describe: () => ({ nickname: 'VM 103' }) } as never,
  })
  return async (operation: string, body: Record<string, unknown>): Promise<DevError> => {
    try {
      await providers.get(operation)!({ scope, body } as DevCommand)
    } catch (error) {
      return error as DevError
    }
    throw new Error(`${operation} did not refuse`)
  }
}

describe('a refusal while the machine is offline (adea#341)', () => {
  test('says the machine is offline in the words Settings uses, never "malformed"', async () => {
    const call = registered(
      fakeMachines(
        'unreachable',
        new CoreError('machine_down', 'ssh: connect to host vm103 port 22: Connection refused')
      )
    )
    const refusal = await call('dev.machine.harnesses', { machine: 'vm103' })
    expect(refusal).toEqual({
      code: 'remote_unavailable',
      retryable: true,
      message: "VM 103 can't be reached. Reconnect it in Your machines.",
    })
  })

  test('a root operation names the root’s machine', async () => {
    const roots = {
      roots: () => [{ id: 'root-1', machine: 'vm103' }],
      gitStatus: async () => {
        throw new CoreError('timeout', 'Herdr Core did not answer machine.exec in 10000 ms')
      },
    } as unknown as Partial<MachineRoots>
    const call = registered(fakeMachines('unreachable', undefined), roots)
    expect(await call('dev.machine.gitStatus', { rootId: 'root-1' })).toMatchObject({
      code: 'remote_unavailable',
      message: "VM 103 can't be reached. Reconnect it in Your machines.",
    })
  })

  test('a connected machine keeps its own typed reason; an untyped error is typed, not passed through', async () => {
    const machines = fakeMachines('connected', new CoreError('spawn_failed', 'cannot start sh'))
    const typed = await machineRefusal(new CoreError('spawn_failed', 'cannot start sh'), 'vm103', {
      machines,
    })
    expect(typed).toEqual({ code: 'spawn_failed', retryable: false, message: 'cannot start sh' })
    const known = await machineRefusal(
      new MachineError('hc_missing', 'claude is not installed'),
      'vm103',
      {
        machines,
      }
    )
    expect(known.code).toBe('capability_unavailable')
    const plain = await machineRefusal(new Error('socket hung up'), 'vm103', { machines })
    expect(plain).toMatchObject({ code: 'unavailable', retryable: true })
  })

  test('the offline line falls back to the machine’s own name', () => {
    expect(machineOfflineRefusal('vm103').message).toBe(
      "vm103 can't be reached. Reconnect it in Your machines."
    )
  })
})
