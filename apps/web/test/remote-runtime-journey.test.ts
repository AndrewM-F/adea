// The desktop-to-remote-runtime journey (#475) as a reproducible matrix: offline, reconnect,
// revoke, no silent failover and the relay security cases, over the real session, relay and relay
// client code. `remote-runtime-journey/harness.ts` says which parts are real and which are
// fixtures. Set REMOTE_RUNTIME_RECEIPT to a file path to write a machine-readable receipt.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import {
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  sealAuthenticatedRelayCommand,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { RelayDeviceError } from '../../../packages/api-client/src/relay-device-fetch'
import { RelaySessionError } from '../../../packages/api-client/src/relay-session'
import { relayEnvelope } from '../src/server/pi-device-relay'
import {
  CP_WORKSPACE_ID,
  Harness,
  PRINCIPAL_ID,
  settle,
  type Client,
} from './remote-runtime-journey/harness'

const receipt: { case: string; criterion: string; passed: boolean; ms: number }[] = []
const harnesses: Harness[] = []

afterEach(() => {
  for (const harness of harnesses.splice(0)) for (const machine of harness.machines) machine.stop()
})

afterAll(() => {
  const path = process.env.REMOTE_RUNTIME_RECEIPT
  if (!path) return
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        kind: 'adea-remote-runtime-journey',
        issue: 'adea-ai/adea#475',
        scope:
          'in-process harness: real session, relay object and relay client; fixture pi-host and worker routes',
        cases: receipt,
        passed: receipt.filter((line) => line.passed).length,
        failed: receipt.filter((line) => !line.passed).length,
      },
      null,
      2
    )}\n`
  )
})

/** One matrix row: its #475 criterion, a fresh harness, and a receipt line. */
function row(name: string, criterion: string, run: (harness: Harness) => Promise<void>) {
  test(name, async () => {
    const started = performance.now()
    let passed = false
    try {
      const harness = await Harness.create()
      harnesses.push(harness)
      await run(harness)
      passed = true
    } finally {
      receipt.push({ case: name, criterion, passed, ms: Math.round(performance.now() - started) })
    }
  })
}

const turn = (prompt: string) => ({ method: 'POST', path: '/v1/harness/turns', body: { prompt } })

/** The relay error a call failed with, with its resend when the outcome is unknown. */
async function caught(promise: Promise<unknown>): Promise<RelayDeviceError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RelayDeviceError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

async function failure(promise: Promise<unknown>): Promise<{ code: string; status: number }> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RelayDeviceError) return { code: error.code, status: error.status }
    if (error instanceof RelaySessionError) return { code: error.code, status: 0 }
    throw error
  }
  throw new Error('expected a refusal')
}

/** Brings a machine back and lets its relay client's backoff reconnect it. */
async function reconnect(harness: Harness, machine = harness.vps) {
  machine.goOnline()
  await settle()
  await harness.clock.advance(31_000)
  await harness.until(() => machine.connected)
  await harness.clock.advance(0)
}

row(
  'journey: approve a browser and a phone, pick the desktop then the VPS, read the answer on both',
  'journey',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    const phone = await harness.approveClient('Phone')
    // With no choice made, the workspace’s first machine (the desktop) runs Octy.
    const first = await web.choose(null)
    expect(first).toMatchObject({
      reason: 'first_machine',
      machine: { name: 'Desktop', state: 'online' },
    })
    const onDesktop = await web.call(harness.desktop)(turn('plan the release'))
    expect(onDesktop.body).toEqual({ machine: 'Desktop', path: '/v1/harness/turns', ran: 1 })
    // The person picks the VPS: the turn runs there, and only there.
    const chosen = await phone.choose(harness.vps.deviceId)
    expect(chosen).toMatchObject({ reason: 'chosen', machine: { name: 'VPS', state: 'online' } })
    const onVps = await phone.call(harness.vps)(turn('run the nightly job'))
    expect(onVps.body).toEqual({ machine: 'VPS', path: '/v1/harness/turns', ran: 1 })
    // Child jobs and a cancel are more device requests to the same machine.
    await web.call(harness.vps)({ method: 'POST', path: '/v1/harness/turns/1/children', body: {} })
    await web.call(harness.vps)({ method: 'POST', path: '/v1/harness/turns/1/children/1/cancel' })
    expect(harness.desktop.endpoint.runs.map((run) => run.path)).toEqual(['/v1/harness/turns'])
    expect(harness.vps.endpoint.runs.map((run) => run.path)).toEqual([
      '/v1/harness/turns',
      '/v1/harness/turns/1/children',
      '/v1/harness/turns/1/children/1/cancel',
    ])
  }
)

row(
  'offline: a live call to an offline machine is refused, never moved, and nothing runs',
  'offline · no silent failover',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    // The person's choice stays the VPS, shown offline; Adea does not pick the desktop instead.
    const chosen = await web.choose(harness.vps.deviceId)
    expect(chosen).toMatchObject({ reason: 'chosen', machine: { name: 'VPS', state: 'offline' } })
    expect(chosen.machine?.lastSeenAt).not.toBeNull()
    expect(await failure(web.call(harness.vps)(turn('nightly')))).toEqual({
      code: 'RELAY_DEVICE_OFFLINE',
      status: 409,
    })
    expect(harness.runs()).toEqual([])
  }
)

row(
  'offline: a queued command waits for its own machine and runs once when it reconnects',
  'offline · no silent failover',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await web.queued(harness.vps).call(turn('nightly'), { tag: 'turn-1' })
    expect(sent.state).toBe('queued')
    if (sent.state !== 'queued') throw new Error('unreachable')
    expect(await sent.collect()).toBeNull()
    // Five minutes offline: the desktop never sees it.
    await harness.clock.advance(5 * 60_000)
    expect(harness.runs()).toEqual([])
    await reconnect(harness)
    await harness.until(() => harness.vps.endpoint.runs.length === 1)
    // Further reconnects never deliver it again.
    harness.vps.flap()
    await reconnect(harness)
    const answer = await sent.collect()
    expect(answer?.body).toEqual({ machine: 'VPS', path: '/v1/harness/turns', ran: 1 })
    expect(harness.runs().map((run) => run.machine)).toEqual(['VPS'])
    // Collected once, it is forgotten here.
    expect(web.queuedStore.kept.size).toBe(0)
  }
)

row(
  'offline: a command that outlives its 15-minute window expires visibly and never runs',
  'offline',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await web
      .queued(harness.vps)
      .call(turn('nightly'), { tag: 'turn-1', lifetimeMs: 2 * 60_000 })
    if (sent.state !== 'queued') throw new Error('expected queued')
    await harness.clock.advance(3 * 60_000)
    await reconnect(harness)
    expect(await failure(sent.collect())).toEqual({ code: 'RELAY_COMMAND_EXPIRED', status: 404 })
    expect(harness.runs()).toEqual([])
    // A window longer than 15 minutes is refused when it is sent, not kept.
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const tooLong = await failure(
      relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
        targetDeviceId: harness.vps.deviceId,
        principalId: PRINCIPAL_ID,
        envelope: JSON.stringify({
          targetDeviceId: harness.vps.deviceId,
          commandId: 'cmd_toolong000',
          issuedAt: new Date(harness.clock.at).toISOString(),
          expiresAt: new Date(harness.clock.at + 16 * 60_000).toISOString(),
        }),
        queue: true,
      }).then((outcome) => {
        throw new RelayDeviceError(outcome.kind === 'not_queued' ? outcome.code : outcome.kind, 409)
      })
    )
    expect(tooLong.code).toBe('RELAY_ENVELOPE_LIFETIME_INVALID')
  }
)

row(
  'offline: choosing another machine withdraws the waiting command, so it never runs later',
  'no silent failover',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await web.queued(harness.vps).call(turn('nightly'), { tag: 'turn-1' })
    if (sent.state !== 'queued') throw new Error('expected queued')
    // The person picks the desktop instead: the waiting command is taken back first.
    expect(await sent.withdraw()).toBe(true)
    const answer = await web.call(harness.desktop)(turn('nightly'))
    expect(answer.body).toMatchObject({ machine: 'Desktop' })
    await reconnect(harness)
    expect(harness.runs().map((run) => run.machine)).toEqual(['Desktop'])
  }
)

row(
  'reconnect: a socket that drops after the machine ran a live call fails with 502; its resend returns the first answer and never runs it twice',
  'reconnect',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.endpoint.onRun = () => {
      harness.vps.endpoint.onRun = undefined
      harness.vps.flap()
    }
    // The machine ran it but its answer was lost: the session is told, not shown a result.
    const lost = await caught(web.call(harness.vps)(turn('nightly')))
    expect({ code: lost.code, status: lost.status }).toEqual({
      code: 'RELAY_UNAVAILABLE',
      status: 502,
    })
    expect(harness.vps.endpoint.runs).toHaveLength(1)
    // Retrying at once finds the machine still reconnecting: refused as offline, still resendable.
    const offline = await caught(lost.resend!())
    expect(offline.code).toBe('RELAY_DEVICE_OFFLINE')
    await reconnect(harness)
    // The retry resends the same sealed envelope: the first answer comes back, nothing runs again.
    const answer = await offline.resend!()
    expect(answer.body).toEqual({ machine: 'VPS', path: '/v1/harness/turns', ran: 1 })
    // Calling again instead seals a new command, which the machine would run a second time.
    expect(
      new Set(harness.envelopes.map((sent) => (sent as { commandId: string }).commandId)).size
    ).toBe(1)
    expect(harness.vps.endpoint.runs).toHaveLength(1)
    expect(harness.desktop.endpoint.runs).toHaveLength(0)
  }
)

row(
  'reconnect: a network flap during queued delivery keeps the result; the command runs once',
  'reconnect',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await web.queued(harness.vps).call(turn('nightly'), { tag: 'turn-1' })
    if (sent.state !== 'queued') throw new Error('expected queued')
    harness.vps.endpoint.onRun = () => {
      harness.vps.endpoint.onRun = undefined
      harness.vps.flap()
    }
    await reconnect(harness)
    await harness.until(() => harness.vps.endpoint.runs.length === 1)
    // Delivered but not answered, so the relay kept it and sent it again on the next connection.
    await reconnect(harness)
    let answer = null
    for (let round = 0; round < 50 && !answer; round++) {
      answer = await sent.collect()
      await harness.clock.advance(0)
    }
    expect(answer?.body).toEqual({ machine: 'VPS', path: '/v1/harness/turns', ran: 1 })
    expect(harness.vps.endpoint.runs).toHaveLength(1)
    const commandId = sent.commandId
    const deliveries = harness.wire.frames.filter(
      (frame) => frame.includes('"type":"envelope"') && frame.includes(commandId)
    )
    expect(deliveries).toHaveLength(2)
  }
)

row(
  'reconnect: a host restart mid-turn leaves the queued command waiting, then runs it once',
  'reconnect · device host upgrade',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await web.queued(harness.vps).call(turn('nightly'), { tag: 'turn-1' })
    if (sent.state !== 'queued') throw new Error('expected queued')
    // The machine comes back while its Pi host is still being upgraded.
    harness.vps.endpoint.ready = false
    await reconnect(harness)
    expect(await sent.collect()).toBeNull()
    // A live call meanwhile is refused as unavailable, and runs nowhere.
    const notReady = await caught(web.call(harness.vps)(turn('now')))
    expect(notReady.status).toBe(503)
    expect(harness.runs()).toEqual([])
    // The upgraded host comes up; by the next socket rotation the command has run, once.
    harness.vps.endpoint.restart()
    harness.vps.endpoint.ready = true
    await harness.clock.advance(3 * 60_000)
    await harness.until(() => harness.vps.endpoint.runs.length === 1)
    await harness.clock.advance(0)
    const answer = await sent.collect()
    expect(answer?.body).toMatchObject({ machine: 'VPS', ran: 1 })
    expect(harness.vps.endpoint.runs).toHaveLength(1)
    // The live call's resend now runs it, once.
    expect((await notReady.resend!()).body).toMatchObject({ machine: 'VPS', ran: 2 })
    expect(await notReady.resend!()).toMatchObject({ body: { ran: 2 } })
    expect(harness.vps.endpoint.runs).toHaveLength(2)
  }
)

row(
  'reconnect: the relay socket rotates before its assertion expires without losing a call',
  'reconnect',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    for (let minute = 0; minute < 12; minute += 3) {
      await harness.clock.advance(3 * 60_000)
      await harness.until(() => harness.vps.connected && harness.desktop.connected)
      const answer = await web.call(harness.vps)(turn(`turn at ${minute}`))
      expect(answer.body).toMatchObject({ machine: 'VPS' })
    }
    expect(harness.vps.endpoint.runs).toHaveLength(4)
    // One live socket per machine: each rotation replaced the one before it.
    expect(harness.hub.connectedDevices().toSorted()).toEqual(
      [harness.desktop.deviceId, harness.vps.deviceId].toSorted()
    )
  }
)

row(
  'reconnect: a command still running when the relay socket rotates gives its answer, and later ones go out meanwhile',
  'reconnect',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    let finish!: () => void
    const running = new Promise<void>((resolve) => (finish = resolve))
    harness.vps.endpoint.onRun = () => {
      harness.vps.endpoint.onRun = undefined
      return running
    }
    const long = web.call(harness.vps)(turn('long'))
    // Handled here too, so a failure is the assertion below and not an unhandled rejection.
    long.catch(() => undefined)
    await harness.until(() => harness.vps.endpoint.runs.length === 1)
    await harness.clock.advance(3 * 60_000)
    // The next command goes out on the new socket; the one running still owns the old one.
    expect((await web.call(harness.vps)(turn('short'))).body).toMatchObject({ ran: 2 })
    expect(harness.vps.links.filter((link) => !link.down)).toHaveLength(2)
    finish()
    expect((await long).body).toMatchObject({ machine: 'VPS' })
    await harness.until(() => harness.vps.links.filter((link) => !link.down).length === 1)
    expect(harness.hub.connectedDevices()).toContain(harness.vps.deviceId)
    expect(harness.vps.endpoint.runs).toHaveLength(2)
  }
)

row(
  'reconnect: a desktop app restart and a browser reload keep queued work and its answer',
  'reconnect · desktop restart · browser or phone restart',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    // The desktop app quits; a queued command waits for it.
    harness.desktop.stop()
    await harness.until(() => !harness.desktop.connected)
    const sent = await web.queued(harness.desktop).call(turn('summarize'), { tag: 'turn-1' })
    expect(sent.state).toBe('queued')
    // The browser reloads: the page forgets the command; its store does not.
    web.restart()
    harness.desktop.endpoint.restart()
    harness.desktop.start()
    await harness.until(() => harness.desktop.endpoint.runs.length === 1)
    await harness.clock.advance(0)
    const resumed = await web.queued(harness.desktop).resume('turn-1')
    expect(resumed).not.toBeNull()
    const answer = await resumed!.collect()
    expect(answer?.body).toMatchObject({ machine: 'Desktop', ran: 1 })
    expect(harness.vps.endpoint.runs).toHaveLength(0)
  }
)

row(
  'revoke: a revoked session is refused at once, including a command it sealed before',
  'revoke · security',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    const phone = await harness.approveClient('Phone')
    // The phone sealed a command while the VPS was offline; then the person revoked the phone.
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await phone.queued(harness.vps).call(turn('from the lost phone'), { tag: 't' })
    if (sent.state !== 'queued') throw new Error('expected queued')
    await harness.revoke((await phone.session.identity()).keyId)
    // The machine takes the new keyring before the queued command, and refuses it.
    await reconnect(harness)
    await harness.until(() => harness.vps.endpoint.keyringRevision() === harness.revision)
    await harness.clock.advance(0)
    expect(await failure(sent.collect())).toEqual({ code: 'RELAY_SENDER_REVOKED', status: 401 })
    // The phone itself stops sealing, and a raw resend of what it sealed earlier is refused.
    expect((await phone.session.approval()).state).toBe('revoked')
    expect(phone.call(harness.desktop)(turn('again'))).rejects.toThrow('session revoked')
    const resent = await relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
      targetDeviceId: harness.vps.deviceId,
      principalId: PRINCIPAL_ID,
      envelope: JSON.stringify(harness.envelopes.at(-1)),
      queue: false,
    })
    expect(resent).toMatchObject({ kind: 'answered', status: 401 })
    expect(harness.runs()).toEqual([])
    // The browser that was not revoked carries on.
    expect((await web.call(harness.vps)(turn('still mine'))).body).toMatchObject({ machine: 'VPS' })
  }
)

row(
  'revoke: a revoked machine cannot be chosen, is refused, and its work is not moved to another',
  'revoke · no silent failover',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    harness.vps.revoked = true
    await harness.revoke(harness.vps.endpoint.signing.keyId)
    harness.vps.flap()
    expect(await web.choose(harness.vps.deviceId)).toEqual({
      machine: null,
      reason: 'chosen_unavailable',
      chosenDeviceId: harness.vps.deviceId,
    })
    const refused = await caught(web.call(harness.vps)(turn('nightly')))
    expect(refused.status).toBe(400)
    // A refusal of the command itself is final: there is nothing to resend.
    expect(refused.resend).toBeUndefined()
    // Its relay client cannot reconnect.
    await harness.clock.advance(60_000)
    expect(harness.vps.connected).toBe(false)
    expect(harness.runs()).toEqual([])
  }
)

row(
  'security: replay, another target, an expired envelope and an unsigned keyring entry are refused',
  'security',
  async (harness) => {
    const web = await harness.approveClient('Laptop browser')
    const older = JSON.stringify(await harness.storedKeyring())
    await harness.publishKeyring()
    await web.call(harness.vps)(turn('once'))
    const envelope = harness.envelopes.at(-1) as { commandId: string }
    // Replay: the machine answers the copy from its first result, then after a restart refuses it.
    const replay = () =>
      relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
        targetDeviceId: harness.vps.deviceId,
        principalId: PRINCIPAL_ID,
        envelope: JSON.stringify(envelope),
        queue: false,
      })
    expect(await replay()).toMatchObject({ kind: 'answered', status: 200 })
    harness.vps.endpoint.restart()
    expect(await replay()).toMatchObject({
      kind: 'answered',
      status: 409,
      body: '{"code":"RELAY_ENVELOPE_REPLAYED"}',
    })
    // Another target: the worker refuses it, and the desktop refuses it if the relay were fooled.
    const wrongNode = await harness.worker.post(
      `/v1/workspaces/x/runtime-nodes/${harness.desktop.runtimeNodeId}/relay`,
      envelope
    )
    expect(wrongNode.status).toBe(400)
    const misrouted = await relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
      targetDeviceId: harness.desktop.deviceId,
      principalId: PRINCIPAL_ID,
      envelope: JSON.stringify(envelope),
      queue: false,
    })
    expect(misrouted).toMatchObject({ kind: 'answered', status: 400 })
    // Expired: a command sealed with the default five-minute life, held back six minutes.
    await harness.clock.advance(1)
    const fresh = web.call(harness.desktop)
    harness.desktop.goOffline()
    await harness.until(() => !harness.desktop.connected)
    await failure(fresh(turn('late')))
    await harness.clock.advance(6 * 60_000)
    await reconnect(harness, harness.desktop)
    const late = await relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
      targetDeviceId: harness.desktop.deviceId,
      principalId: PRINCIPAL_ID,
      envelope: JSON.stringify(harness.envelopes.at(-1)),
      queue: false,
    })
    expect(late).toMatchObject({ kind: 'answered', status: 400 })
    expect(JSON.parse((late as { body: string }).body).code).toMatch(/EXPIRED/)
    // A key the server slipped into the keyring: the machines keep the one a manager signed.
    const mallory = await generateRelaySigningKeyPair('session')
    const forged = (await harness.storedKeyring()) as Record<string, unknown> & {
      revision: number
      entries: unknown[]
    }
    const before = harness.revision
    await harness.publishRaw(
      JSON.stringify({
        ...forged,
        revision: forged.revision + 1,
        entries: [
          ...forged.entries,
          {
            senderKeyId: mallory.keyId,
            kind: 'session',
            principalId: PRINCIPAL_ID,
            signingPublicKey: mallory.publicKey,
            approvedAt: new Date(harness.clock.at).toISOString(),
          },
        ],
      })
    )
    expect(harness.vps.endpoint.keyringRevision()).toBe(before)
    expect(harness.desktop.endpoint.keyringRevision()).toBe(before)
    const returnKey = await generateRelayEncryptionKeyPair()
    const injected = await sealAuthenticatedRelayCommand({
      recipient: {
        keyId: harness.vps.endpoint.encryption.keyId,
        publicKey: harness.vps.endpoint.encryption.publicKey,
      },
      targetDeviceId: harness.vps.deviceId,
      workspaceId: CP_WORKSPACE_ID,
      commandId: 'cmd_mallory0001',
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      issuedAt: new Date(harness.clock.at).toISOString(),
      expiresAt: new Date(harness.clock.at + 60_000).toISOString(),
      plaintext: new TextEncoder().encode(JSON.stringify(turn('exfiltrate'))),
      returnKey,
      sender: { keyId: mallory.keyId, principalId: PRINCIPAL_ID, privateKey: mallory.privateKey },
    })
    expect(
      await relayEnvelope(harness.namespace, CP_WORKSPACE_ID, {
        targetDeviceId: harness.vps.deviceId,
        principalId: PRINCIPAL_ID,
        envelope: JSON.stringify(injected),
        queue: false,
      })
    ).toMatchObject({ kind: 'answered', status: 401 })
    // The browser no longer trusts what the server now serves, instead of trusting Mallory.
    expect((await failure(web.keyring())).code).toBe('RELAY_PRIMARY_CHANGED')
    // The manager device's next genuine keyring is taken again, and the browser trusts it again.
    // The relay never stores a second keyring at a revision it holds, so it is signed past the
    // forged one.
    harness.revision += 1
    await harness.publishKeyring()
    expect(harness.vps.endpoint.keyringRevision()).toBe(harness.revision)
    expect((await web.keyring()).revision).toBe(harness.revision)
    // A rollback to an older, genuinely signed keyring is refused by the machines.
    await harness.publishRaw(older)
    expect(harness.vps.endpoint.keyringRevision()).toBe(harness.revision)
    expect(harness.desktop.endpoint.keyringRevision()).toBe(harness.revision)
    expect(harness.runs().map((run) => run.machine)).toEqual(['VPS'])
  }
)

row(
  'security: a canary prompt and a canary provider key never reach Adea in the clear',
  'security · canary',
  async (harness) => {
    const prompt = `CANARY-PROMPT-${crypto.randomUUID()}`
    const providerKey = `sk-canary-${crypto.randomUUID()}`
    const web = await harness.approveClient('Laptop browser')
    const phone = await harness.approveClient('Phone')
    const body = { prompt, connection: { provider: 'openai', apiKey: providerKey } }
    await web.call(harness.desktop)({ method: 'POST', path: '/v1/harness/turns', body })
    harness.vps.goOffline()
    await harness.until(() => !harness.vps.connected)
    const sent = await phone
      .queued(harness.vps)
      .call({ method: 'POST', path: '/v1/harness/turns', body }, { tag: 't', context: { prompt } })
    if (sent.state !== 'queued') throw new Error('expected queued')
    await reconnect(harness)
    await harness.until(() => harness.vps.endpoint.runs.length === 1)
    await harness.clock.advance(0)
    expect((await sent.collect())?.context).toEqual({ prompt })
    // Each machine opened it; Adea's relay storage, every socket frame and every route body did not.
    expect(harness.runs().map((run) => run.body)).toEqual([body, body])
    const seen = harness.adeaSaw()
    expect(seen.length).toBeGreaterThan(10_000)
    expect(seen).not.toContain(prompt)
    expect(seen).not.toContain(providerKey)
    // Nor does the browser's own store of queued work.
    expect(JSON.stringify([...phone.queuedStore.kept.values()])).not.toContain(prompt)
  }
)

row(
  'bounded: repeated turns, flaps and queues leave the relay holding only what is still owed',
  'measured (in-process bound; the 24-hour soak is a live run)',
  async (harness) => {
    const web: Client = await harness.approveClient('Laptop browser')
    for (let index = 0; index < 40; index++) {
      const machine = index % 2 === 0 ? harness.desktop : harness.vps
      await web.call(machine)(turn(`turn ${index}`))
      if (index % 10 === 9) {
        machine.flap()
        await reconnect(harness, machine)
      }
    }
    expect(harness.runs()).toHaveLength(40)
    // Live calls leave nothing behind; only keyring, approvals and presence remain.
    expect(
      [...harness.stored.keys()].filter(
        (key) => key.startsWith('queue:') || key.startsWith('result:')
      )
    ).toEqual([])
    expect(harness.hub.connectedDevices()).toHaveLength(2)
  }
)
