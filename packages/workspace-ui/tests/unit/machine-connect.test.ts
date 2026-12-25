import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  connectMachine,
  createAccountPeerLink,
  readMachineSelection,
  readMachineSessions,
  type MachineRelaySession,
} from '../../src/machine-relay'

const primaryDeviceId = `rnr_${'1'.repeat(26)}`
const laptopDeviceId = `rnr_${'2'.repeat(26)}`

function client(
  nodes: readonly Record<string, unknown>[],
  presence: readonly Record<string, unknown>[] = [],
  octyHost?: string | null
) {
  const routed: string[] = []
  return {
    routed,
    client: {
      listRuntimeNodes: async () => ({ nodes }),
      relayJson: async (path: string) => {
        // An older server has no Octy host route: the page's own choice stands.
        if (path.endsWith('/relay/octy-host') && octyHost !== undefined)
          return { host: octyHost, updatedAt: null }
        if (!path.endsWith('/relay/presence')) throw new Error(`unexpected ${path}`)
        return { machines: presence }
      },
      useMachineModelConnections: (workspaceId: string, models: unknown) =>
        routed.push(models ? `models:${workspaceId}` : 'models:adea'),
      useMachineLeadTurns: (workspaceId: string, turns: unknown) =>
        routed.push(turns ? `leads:${workspaceId}` : 'leads:adea'),
      // The lead client reads a turn's events and answers its questions.
      useMachineLeadEvents: (workspaceId: string, lead: Record<string, unknown> | null) =>
        routed.push(
          lead
            ? `events:${workspaceId}:${typeof lead.leadTurnEvents}:${typeof lead.answerQuestion}`
            : 'events:adea'
        ),
      useMachineContent: (workspaceId: string, content: unknown) =>
        routed.push(content ? `content:${workspaceId}` : 'content:adea'),
      // The synced library reads the sync route as this client; nothing here calls it.
      syncTransport: () => ({
        fetch: async () => {
          throw new Error('no network in this test')
        },
        baseUrl: 'https://adea.test',
        authHeaders: () => ({}),
      }),
    } as unknown as AgentHqApiClient,
  }
}

const session = (state: 'pending' | 'approved', scope?: 'content' | 'own', ownMachines?: boolean) =>
  ({
    ...(ownMachines === undefined ? {} : { ownMachines: async () => ownMachines }),
    pinned: async () => state === 'approved',
    identity: async () => ({ keyId: 'key-1' }),
    // This server does not guard a kept keyring, so each call reads it.
    keptKeyring: async () => null,
    approval: async () =>
      state === 'approved'
        ? {
            state,
            keyring: {
              primaryDeviceId,
              workspaceId: `wsp_${'0'.repeat(26)}`,
              entries: [
                { senderKeyId: 'key-1', ...(scope ? { scope } : {}) },
                { kind: 'device', deviceId: primaryDeviceId },
                { kind: 'device', deviceId: laptopDeviceId },
              ],
            },
          }
        : { state },
  }) as unknown as MachineRelaySession

const paired = {
  id: 'node-1',
  displayName: 'Desk',
  pairingState: 'paired',
  controlPlaneRuntimeNodeRefId: primaryDeviceId,
}
const laptop = {
  id: 'node-2',
  displayName: 'Laptop',
  pairingState: 'paired',
  controlPlaneRuntimeNodeRefId: laptopDeviceId,
}

test('an approved browser runs lead turns and model connections on a machine that can run them', async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  expect(connected.historyOpens).toBe(true)
  // Synced items open from the sync log with this session's own key, whichever machine serves.
  expect(typeof connected.synced?.refresh).toBe('function')
  expect(connected.choice).toMatchObject({
    reason: 'first_machine',
    machine: { deviceId: primaryDeviceId },
  })
  expect(host.routed).toEqual([
    'content:workspace',
    'models:workspace',
    'leads:workspace',
    'events:workspace:function:function',
  ])
})

test('without approval, the workspace stays on Adea and opens nothing', async () => {
  const pending = client([paired])
  expect(
    await connectMachine({
      client: pending.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('pending'),
    })
  ).toEqual({ historyOpens: false, machines: [], choice: null, synced: null })
  expect(pending.routed).toEqual(['models:adea', 'leads:adea', 'events:adea', 'content:adea'])
})

test('an approved browser opens history even when no machine can serve it', async () => {
  const unpaired = client([{ ...paired, pairingState: 'revoked' }])
  expect(
    await connectMachine({
      client: unpaired.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true, choice: { reason: 'no_machine' } })
  expect(unpaired.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
  const failing = client([])
  ;(failing.client as unknown as { listRuntimeNodes: () => Promise<unknown> }).listRuntimeNodes =
    async () => ({})
  expect(
    await connectMachine({
      client: failing.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true })
  expect(failing.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test("a member's content-only key opens history but never commands a machine", async () => {
  const host = client([paired])
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved', 'content'),
  })
  expect(connected.historyOpens).toBe(true)
  expect(host.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test('a chosen second machine serves the workspace, offline or not, and is never swapped', async () => {
  const host = client(
    [paired, laptop],
    [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }]
  )
  const chosen = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: laptopDeviceId,
    session: session('approved'),
  })
  // The laptop is offline while the desk is online: the choice stays the laptop.
  expect(chosen.historyOpens).toBe(true)
  expect(chosen.choice).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: laptopDeviceId, runtimeNodeId: 'node-2', state: 'offline' },
  })
  expect(chosen.machines.map((machine) => machine.name)).toEqual(['Desk', 'Laptop'])
})

test("the workspace's Octy host on Adea wins over this page's last choice, for every member", async () => {
  const host = client([paired, laptop], [], laptopDeviceId)
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: null,
    session: session('approved'),
  })
  expect(connected.choice).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: laptopDeviceId },
  })
  // Off on Adea: no machine runs Octy, and history still opens.
  const off = client([paired, laptop], [], 'off')
  expect(
    await connectMachine({
      client: off.client,
      workspaceId: 'workspace',
      canManage: async () => true,
      chosenDeviceId: laptopDeviceId,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true, choice: { machine: null, reason: 'off' } })
  expect(off.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test("a member's group turns run on a machine they paired, never on the workspace's Octy host", async () => {
  // Adea lists a plain member only their own machines (#388); the Octy host is the owner's desk.
  const host = client([laptop], [], primaryDeviceId)
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => false,
    canInvoke: async () => false,
    session: session('approved'),
  })
  expect(connected.choice).toMatchObject({
    reason: 'own_machine',
    machine: { deviceId: laptopDeviceId, runtimeNodeId: 'node-2' },
  })
  expect(host.routed).toEqual([
    'content:workspace',
    'models:workspace',
    'leads:workspace',
    'events:workspace:function:function',
  ])
})

test('a member with no machine of their own runs nothing, and is told to connect one', async () => {
  const host = client([], [], primaryDeviceId)
  expect(
    await connectMachine({
      client: host.client,
      workspaceId: 'workspace',
      canManage: async () => false,
      canInvoke: async () => false,
      session: session('approved'),
    })
  ).toMatchObject({ historyOpens: true, choice: { machine: null, reason: 'no_own_machine' } })
  expect(host.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

const connectMember = (scope: 'content' | 'own', ready: boolean, canInvoke = false) =>
  connectMachine({
    client: client([], [], primaryDeviceId).client,
    workspaceId: 'workspace',
    canManage: async () => false,
    canInvoke: async () => canInvoke,
    session: session('approved', scope, ready),
  })

test('a member is offered to connect a computer only when the workspace can take one', async () => {
  expect((await connectMember('content', true)).ownMachineOffered).toBe(true)
  expect((await connectMember('own', true)).ownMachineOffered).toBe(true)
  expect((await connectMember('content', false)).ownMachineOffered).toBeUndefined()
  // An owner or admin uses the workspace's machines.
  expect((await connectMember('content', true, true)).ownMachineOffered).toBeUndefined()
})

const readMemberSelection = (scope: 'content' | 'own') =>
  readMachineSelection({
    client: client([laptop], [], primaryDeviceId).client,
    workspaceId: 'workspace',
    chosenDeviceId: null,
    canInvoke: async () => false,
    session: session('approved', scope),
  })

test('a browser that only reads history shows no machine as its own when presence is read again', async () => {
  expect(await readMemberSelection('content')).toEqual({ machines: [], choice: null })
  expect((await readMemberSelection('own'))?.choice).toMatchObject({ reason: 'own_machine' })
})

test('an owner, or a person whose role cannot be read, keeps the Octy host', async () => {
  for (const canInvoke of [
    async () => true,
    async () => undefined,
    async () => {
      throw new Error('members unavailable')
    },
  ]) {
    const host = client([paired, laptop], [], primaryDeviceId)
    expect(
      (
        await connectMachine({
          client: host.client,
          workspaceId: 'workspace',
          canManage: async () => true,
          canInvoke,
          session: session('approved'),
        })
      ).choice
    ).toMatchObject({ reason: 'chosen', machine: { deviceId: primaryDeviceId } })
  }
})

test('a removed chosen machine runs no turns, and no other machine stands in', async () => {
  const host = client([paired, { ...laptop, pairingState: 'revoked' }])
  const chosen = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: laptopDeviceId,
    session: session('approved'),
  })
  expect(chosen).toMatchObject({
    historyOpens: true,
    choice: { machine: null, reason: 'chosen_unavailable', chosenDeviceId: laptopDeviceId },
  })
  // History still opens; no machine runs turns until the person picks again.
  expect(host.routed).toEqual(['content:workspace', 'models:adea', 'leads:adea', 'events:adea'])
})

test('a saved machine that can no longer run Octy falls back to the only approved machine, kept on Adea', async () => {
  // A fresh install: the workspace still names an old pairing, and only this computer can serve.
  const host = client([paired, { ...laptop, pairingState: 'revoked' }], [], laptopDeviceId)
  const read = host.client.relayJson.bind(host.client)
  const written: unknown[] = []
  ;(host.client as unknown as { relayJson: unknown }).relayJson = async (
    path: string,
    init?: RequestInit
  ) => {
    if (path.endsWith('/relay/octy-host') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { host: string }
      written.push(body.host)
      return { host: body.host, updatedAt: '2026-12-20T00:00:00.000Z' }
    }
    return read(path, init as RequestInit)
  }
  const connected = await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  expect(written).toEqual([primaryDeviceId])
  expect(connected.choice).toMatchObject({
    reason: 'chosen',
    machine: { deviceId: primaryDeviceId },
  })
  expect(connected.autoPicked?.name).toBe('Desk')
  expect(host.routed).toContain('leads:workspace')
})

test('no fallback when two machines could serve, or this person may not change the choice', async () => {
  const stale = `rnr_${'9'.repeat(26)}`
  for (const [nodes, canManage] of [
    [[paired, laptop], true],
    [[paired], false],
  ] as const) {
    const host = client(nodes, [], stale)
    const connected = await connectMachine({
      client: host.client,
      workspaceId: 'workspace',
      canManage: async () => canManage,
      session: session('approved'),
    })
    expect(connected.choice).toEqual({
      machine: null,
      reason: 'chosen_unavailable',
      chosenDeviceId: stale,
    })
    expect(connected.autoPicked).toBeUndefined()
    expect(host.routed).toContain('leads:adea')
  }
})

test("another machine's sessions are read on that machine, and an offline one is refused, not replaced", async () => {
  const posted: string[] = []
  const host = {
    relayEnvelope: async (path: string) => {
      posted.push(path)
      return Response.json({ code: 'RELAY_DEVICE_OFFLINE', queued: false }, { status: 409 })
    },
  } as unknown as AgentHqApiClient
  const approved = {
    ...session('approved'),
    sealCommand: async () => ({ envelope: {}, open: async () => new Uint8Array() }),
  } as unknown as MachineRelaySession
  const machine = {
    deviceId: laptopDeviceId,
    runtimeNodeId: 'node-2',
    name: 'Laptop',
    manager: false,
    state: 'offline',
    lastSeenAt: null,
  } as const
  const refused = await readMachineSessions({
    client: host,
    workspaceId: 'workspace',
    machine,
    session: approved,
  }).catch((error: { code?: string }) => error.code)
  expect(refused).toBe('RELAY_DEVICE_OFFLINE')
  expect(posted).toEqual(['/v1/workspaces/workspace/runtime-nodes/node-2/relay'])
  // A browser that is not approved asks no machine at all.
  await expect(
    readMachineSessions({
      client: host,
      workspaceId: 'workspace',
      machine,
      session: session('pending'),
    })
  ).rejects.toMatchObject({ code: 'RELAY_SESSION_NOT_APPROVED' })
  expect(posted).toHaveLength(1)
})

test('the signed-in desktop on a managing machine drives its own machine over the relay too', async () => {
  // A signed-in desktop has no local agent port, so choosing the primary must still leave working
  // turn, model and event drivers; clearing them would make every turn fail as not connected.
  const own = client([paired, laptop])
  const connected = await connectMachine({
    client: own.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  // Both machines are listed for the picker.
  expect(connected.machines.map((machine) => machine.deviceId)).toEqual([
    primaryDeviceId,
    laptopDeviceId,
  ])
  expect(connected.choice).toMatchObject({
    reason: 'first_machine',
    machine: { deviceId: primaryDeviceId },
  })
  expect(own.routed).toEqual([
    'content:workspace',
    'models:workspace',
    'leads:workspace',
    'events:workspace:function:function',
  ])

  // Switching to another machine and back to the default keeps the drivers installed each time.
  const other = client([paired, laptop])
  const chosen = await connectMachine({
    client: other.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: laptopDeviceId,
    session: session('approved'),
  })
  expect(chosen.choice).toMatchObject({ reason: 'chosen', machine: { deviceId: laptopDeviceId } })
  const back = await connectMachine({
    client: other.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    chosenDeviceId: null,
    session: session('approved'),
  })
  expect(back.choice).toMatchObject({
    reason: 'first_machine',
    machine: { deviceId: primaryDeviceId },
  })
  expect(other.routed.filter((route) => route.endsWith(':adea'))).toEqual([])
})

function ownSession(primaryFingerprint: string) {
  const calls: string[] = []
  let state: 'pending' | 'confirm_primary' | 'approved' = 'pending'
  let polls = 0
  const keyring = { workspaceId: `wsp_${'0'.repeat(26)}`, entries: [] }
  return {
    calls,
    approve: () => {
      state = 'confirm_primary'
    },
    session: {
      pinned: async () => state === 'approved',
      identity: async () => ({ keyId: 'key-1', fingerprint: 'SESS-FPRT-0000-0001' }),
      requestApproval: async (label: string) => {
        calls.push(`request:${label}`)
        return {}
      },
      approval: async () => {
        polls += 1
        // The managing desktop approves after the window asked and checked once.
        if (state === 'pending' && polls > 2 && calls.includes('request:This desktop app'))
          state = 'confirm_primary'
        return state === 'confirm_primary'
          ? { state, primaryFingerprint, keyring }
          : state === 'approved'
            ? { state, keyring }
            : { state }
      },
      trustPrimary: async (trusted: unknown) => {
        calls.push(`pin:${trusted === keyring}`)
        state = 'approved'
      },
    } as unknown as MachineRelaySession,
  }
}

test('the desktop approves its own session and pins only the workspace key it vouches for', async () => {
  const { approveOwnRelaySession } = await import('../../src/machine-relay')
  const registered: string[] = []
  const desktop = (answer: string | null) => ({
    register: async (fingerprint: string) => {
      registered.push(fingerprint)
      return { primaryFingerprint: registered.length > 1 ? answer : null }
    },
  })
  const own = ownSession('MAIN-FPRT-0000-0001')
  expect(
    await approveOwnRelaySession({
      client: {} as AgentHqApiClient,
      workspaceId: 'workspace',
      service: desktop('MAIN-FPRT-0000-0001'),
      session: own.session,
      wait: async () => {},
    })
  ).toBe(true)
  expect(own.calls).toEqual(['request:This desktop app', 'pin:true'])
  expect(registered.every((fingerprint) => fingerprint === 'SESS-FPRT-0000-0001')).toBe(true)

  // A keyring under any other workspace key is never pinned.
  registered.length = 0
  const foreign = ownSession('ELSE-FPRT-0000-0001')
  expect(
    await approveOwnRelaySession({
      client: {} as AgentHqApiClient,
      workspaceId: 'workspace',
      service: desktop('MAIN-FPRT-0000-0001'),
      session: foreign.session,
      wait: async () => {},
    })
  ).toBe(false)
  expect(foreign.calls).toEqual(['request:This desktop app'])

  // A desktop that does not manage never hears back, and gives up without pinning.
  registered.length = 0
  const elsewhere = ownSession('ELSE-FPRT-0000-0001')
  expect(
    await approveOwnRelaySession({
      client: {} as AgentHqApiClient,
      workspaceId: 'workspace',
      service: desktop(null),
      session: elsewhere.session,
      wait: async () => {},
      attempts: 5,
    })
  ).toBe(false)
  expect(elsewhere.calls).toEqual(['request:This desktop app'])
})

test('a window already approved names its key again, so this computer knows it after a relaunch', async () => {
  const { approveOwnRelaySession } = await import('../../src/machine-relay')
  const registered: string[] = []
  const openedBefore = {
    pinned: async () => true,
    identity: async () => ({ keyId: 'key-1', fingerprint: 'SESS-FPRT-0000-0001' }),
    approval: async () => ({ state: 'approved', keyring: {} }),
  } as unknown as MachineRelaySession
  const approve = (register: () => Promise<{ primaryFingerprint: string | null }>) =>
    approveOwnRelaySession({
      client: {} as AgentHqApiClient,
      workspaceId: 'workspace',
      service: {
        register: (fingerprint) => {
          registered.push(fingerprint)
          return register()
        },
      },
      session: openedBefore,
    })
  expect(await approve(async () => ({ primaryFingerprint: null }))).toBe(true)
  expect(registered).toEqual(['SESS-FPRT-0000-0001'])
  // A desktop that cannot take it leaves the window approved; its person is asked instead.
  expect(await approve(() => Promise.reject(new Error('unavailable')))).toBe(true)
})

test('the wait for an approval ends once the workspace that asked is closed', async () => {
  // Each workspace switch left a poll behind for a minute, with the closed workspace's whole view.
  const { approveOwnRelaySession } = await import('../../src/machine-relay')
  const own = ownSession('ELSE-FPRT-0000-0001')
  for (const answer of [null, 'MAIN-FPRT-0000-0001']) {
    let open = true
    let waits = 0
    expect(
      await approveOwnRelaySession({
        client: {} as AgentHqApiClient,
        workspaceId: 'workspace',
        service: { register: async () => ({ primaryFingerprint: answer }) },
        session: answer
          ? ({ ...own.session, approval: async () => ({ state: 'pending' }) } as typeof own.session)
          : own.session,
        wait: async () => {
          waits += 1
          open = waits < 2
        },
        current: () => open,
      })
    ).toBe(false)
    expect(waits).toBe(2)
  }
})

test('a pinned window whose key fell out of the keyring asks again instead of giving up', async () => {
  // The machine paired again (or an earlier request lapsed): the window still trusts the workspace
  // key, but its own key is pending. It used to stop there, unapproved until a relaunch.
  const { approveOwnRelaySession } = await import('../../src/machine-relay')
  const calls: string[] = []
  let asked = false
  let polls = 0
  const keyring = { workspaceId: `wsp_${'0'.repeat(26)}`, entries: [] }
  const repaired = {
    pinned: async () => true,
    identity: async () => ({ keyId: 'key-1', fingerprint: 'SESS-FPRT-0000-0001' }),
    requestApproval: async (label: string) => {
      calls.push(`request:${label}`)
      asked = true
      return {}
    },
    approval: async () => {
      polls += 1
      return asked && polls > 3 ? { state: 'approved', keyring } : { state: 'pending' }
    },
    trustPrimary: async () => {
      calls.push('pin')
    },
  } as unknown as MachineRelaySession
  const registered: string[] = []
  expect(
    await approveOwnRelaySession({
      client: {} as AgentHqApiClient,
      workspaceId: 'workspace',
      service: {
        register: async (fingerprint: string) => {
          registered.push(fingerprint)
          return { primaryFingerprint: null }
        },
      },
      session: repaired,
      wait: async () => {},
    })
  ).toBe(true)
  expect(calls).toEqual(['request:This desktop app'])
  expect(registered).toEqual(['SESS-FPRT-0000-0001'])
})

test('a superseded connection cannot publish model or lead drivers after the roster resolves', async () => {
  const host = client([paired])
  let current = true
  let enteredRoleRead!: () => void
  const waiting = new Promise<void>((resolve) => (enteredRoleRead = resolve))
  let finishRoleRead!: (allowed: boolean) => void
  const role = new Promise<boolean>((resolve) => (finishRoleRead = resolve))
  const opening = connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    current: () => current,
    canManage: async () => {
      enteredRoleRead()
      return role
    },
    session: session('approved'),
  })
  await Promise.race([
    waiting,
    opening.then(() => {
      throw new Error('roster read never started')
    }),
  ])
  expect(host.routed).toEqual(['content:workspace'])
  current = false
  finishRoleRead(true)
  await opening
  expect(host.routed).toEqual(['content:workspace'])
})

test('the keyring a person’s answer needs is read at once; one a background read needs may wait', async () => {
  const host = client([paired])
  type Lead = NonNullable<Parameters<AgentHqApiClient['useMachineLeadEvents']>[1]>
  let lead: Lead | undefined
  host.client.useMachineLeadEvents = (_workspaceId, driver) => void (lead = driver ?? undefined)
  const approved = session('approved')
  const asked: unknown[] = []
  await connectMachine({
    client: host.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: {
      ...approved,
      approval: (urgent) => {
        asked.push(urgent)
        return approved.approval()
      },
    },
  })
  asked.length = 0
  const dispatchId = `dispatch_${'0'.repeat(32)}`
  const answer = {
    dispatchId,
    approvalId: `int_${'0'.repeat(26)}`,
    effectDigest: `sha256:${'a'.repeat(64)}`,
    decision: 'approve',
  } as const
  // This session cannot seal, so each call ends right after it read the keyring.
  await expect(lead!.answerApproval(answer)).rejects.toThrow()
  await expect(
    lead!.leadTurnEvents({ dispatchId, messageId: 'm', afterSeq: 0, waitMs: 0 })
  ).rejects.toThrow()
  expect(asked).toEqual([true, undefined])
})

const offline = async () => {
  throw new TypeError('Failed to fetch')
}

test('a list of machines that cannot be read never reads as a revoked machine', async () => {
  const host = client([paired], [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }])
  const failing = host.client as unknown as { listRuntimeNodes: () => Promise<unknown> }
  const { listRuntimeNodes } = failing
  const hello = { v: 1, operation: 'peer.hello', body: {} } as const
  const unreachable = { kind: 'refused', reason: 'unreachable' }
  const realNow = Date.now
  try {
    failing.listRuntimeNodes = offline
    const link = await createAccountPeerLink({
      client: host.client,
      workspaceId: 'workspace',
      session: session('approved'),
    })
    // Never listed yet: nothing is known about the machine's grant.
    expect(await link.send('account:node-1', hello)).toMatchObject(unreachable)

    failing.listRuntimeNodes = listRuntimeNodes
    const online = [{ machineId: 'account:node-1', name: 'Desk', state: 'online' }]
    expect(await link.machines()).toEqual(online)

    // The network drops, and the kept list has aged out.
    failing.listRuntimeNodes = offline
    Date.now = () => realNow() + 60_000
    expect(await link.machines()).toEqual(online)
    expect(await link.send('account:node-1', hello)).toMatchObject(unreachable)

    // A list that was read and does not name the machine still says it is gone.
    failing.listRuntimeNodes = async () => ({ nodes: [] })
    expect(await link.send('account:node-1', hello)).toMatchObject({ reason: 'revoked' })
  } finally {
    Date.now = realNow
  }
})

/**
 * A machine as its app answers Dev requests over the relay (apps/desktop direct-dev.ts): at most
 * six open at once from one window, and an envelope it has seen is never taken again, one it
 * refused for that limit included.
 */
function busyMachine(host: ReturnType<typeof client>) {
  const seen = new Set<string>()
  const ran: string[] = []
  const held: (() => void)[] = []
  let open = 0
  let most = 0
  const relayed = host.client as unknown as Record<string, unknown>
  relayed.relayEnvelope = async (_path: string, envelope: { id: string; plaintext: string }) => {
    if (seen.has(envelope.id))
      return Response.json({ code: 'RELAY_ENVELOPE_REPLAYED' }, { status: 409 })
    seen.add(envelope.id)
    if (open >= 6) return Response.json({ code: 'RATE_LIMITED' }, { status: 429 })
    open += 1
    most = Math.max(most, open)
    const { operation } = (JSON.parse(envelope.plaintext) as { body: { operation: string } }).body
    ran.push(operation)
    if (operation === 'peer.terminal.read') await new Promise<void>((done) => held.push(done))
    open -= 1
    return Response.json({ status: 200, body: operation })
  }
  const sealing = {
    ...session('approved'),
    sealCommand: async (input: { commandId: string; plaintext: Uint8Array }) => ({
      envelope: { id: input.commandId, plaintext: new TextDecoder().decode(input.plaintext) },
      open: async (result: unknown) => new TextEncoder().encode(JSON.stringify(result)),
    }),
  } as unknown as MachineRelaySession
  return { session: sealing, ran, held, most: () => most }
}

const online = [{ deviceId: primaryDeviceId, online: true, lastSeenAt: null }]
const readTerminal = (terminalId: string) =>
  ({
    v: 1,
    operation: 'peer.terminal.read',
    body: { terminalId, generation: 1, fromSequence: '0', waitMs: 1_500 },
  }) as const

test('many open terminals on an account machine still leave room to type', async () => {
  const host = client([paired], online)
  const desk = busyMachine(host)
  const link = await createAccountPeerLink({
    client: host.client,
    workspaceId: 'workspace',
    session: desk.session,
  })
  const reads = Array.from({ length: 8 }, (_, index) =>
    link.send('account:node-1', readTerminal(`t${index}`))
  )
  const typed = await link.send('account:node-1', {
    v: 1,
    operation: 'peer.terminal.write',
    body: { terminalId: 't0', generation: 1, data: 'bHM=' },
  })
  expect(typed).toMatchObject({ kind: 'answered', status: 200 })
  while (desk.ran.length < 9) {
    desk.held.splice(0).forEach((release) => release())
    await Bun.sleep(1)
  }
  desk.held.splice(0).forEach((release) => release())
  expect((await Promise.all(reads)).map((answer) => answer.kind)).toEqual(Array(8).fill('answered'))
  expect(desk.most()).toBeLessThanOrEqual(6)
})

test('a request the machine was too busy for is sealed again, never posted twice', async () => {
  const host = client([paired], online)
  const desk = busyMachine(host)
  const connect = () =>
    createAccountPeerLink({
      client: host.client,
      workspaceId: 'workspace',
      session: desk.session,
    })
  // Two windows share this browser's key, and so the machine's limit.
  const [first, second] = await Promise.all([connect(), connect()])
  const reads = Array.from({ length: 5 }, (_, index) =>
    first.send('account:node-1', readTerminal(`t${index}`))
  )
  const more = Array.from({ length: 2 }, (_, index) =>
    second.send('account:node-1', readTerminal(`s${index}`))
  )
  while (desk.held.length < 6) await Bun.sleep(1)
  await Bun.sleep(1)
  desk.held.splice(0).forEach((release) => release())
  while (desk.held.length < 1) await Bun.sleep(5)
  desk.held.splice(0).forEach((release) => release())
  expect((await Promise.all([...reads, ...more])).map((answer) => answer.kind)).toEqual(
    Array(7).fill('answered')
  )
})

const refuse = async () => {
  throw new Error('read apart')
}

test('connecting reads the machines, presence and Octy host in one request where the server has it', async () => {
  const apart = client([paired, laptop], undefined, laptopDeviceId)
  const older = await connectMachine({
    client: apart.client,
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  const batched = client([], undefined, null)
  let batches = 0
  const connected = await connectMachine({
    client: Object.assign(batched.client, {
      listRuntimeNodes: refuse,
      relayJson: refuse,
      readRelayMachines: async () => {
        batches += 1
        return {
          keyring: null,
          nodes: [paired, laptop],
          presence: await (apart.client as any).relayJson('/relay/presence'),
          octyHost: { host: laptopDeviceId, updatedAt: null },
        }
      },
    }),
    workspaceId: 'workspace',
    canManage: async () => true,
    session: session('approved'),
  })
  expect(batches).toBe(1)
  expect(connected.machines).toEqual(older.machines)
  expect(connected.choice).toEqual(older.choice)
  expect(connected.choice?.machine?.deviceId).toBe(laptopDeviceId)
})
