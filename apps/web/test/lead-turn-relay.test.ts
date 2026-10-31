import { expect, test } from 'bun:test'
import {
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  sealAuthenticatedRelayCommand,
  sealAuthenticatedRelayResult,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { attestedLeadAnswers, relayedLeadCall } from '../src/server/lead-turn-relay'
import { LeadRuntimeRefusal } from '../src/server/lead-runtime-refusal'

const workspaceId = `wsp_${'0'.repeat(26)}`
const deviceId = `rnr_${'2'.repeat(26)}`
const laptopId = `rnr_${'3'.repeat(26)}`
const principalId = 'user:alice'
const issuedAt = '2026-10-30T12:00:00.000Z'
const now = new Date('2026-10-30T12:00:30.000Z')

/** A workspace whose first paired machine signs the keyring, and one session it approved. */
async function world() {
  const machine = await generateRelaySigningKeyPair('device')
  const encryption = await generateRelayEncryptionKeyPair()
  const laptop = await generateRelaySigningKeyPair('device')
  const laptopEncryption = await generateRelayEncryptionKeyPair()
  const session = await generateRelaySigningKeyPair('session')
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 2,
      issuedAt,
      primaryDeviceId: deviceId,
      primarySigningKeyId: machine.keyId,
      entries: [
        {
          senderKeyId: machine.keyId,
          kind: 'device',
          principalId,
          deviceId,
          signingPublicKey: machine.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: issuedAt,
        },
        {
          senderKeyId: laptop.keyId,
          kind: 'device',
          principalId,
          deviceId: laptopId,
          signingPublicKey: laptop.publicKey,
          encryptionKeyId: laptopEncryption.keyId,
          encryptionPublicKey: laptopEncryption.publicKey,
          approvedAt: issuedAt,
        },
        {
          senderKeyId: session.keyId,
          kind: 'session',
          principalId,
          signingPublicKey: session.publicKey,
          approvedAt: issuedAt,
        },
      ],
    },
    machine
  )
  /** The session's sealed call, answered by the machine with `reply`. */
  async function answer(operation: string, reply: unknown, signer = machine) {
    const onLaptop = signer === laptop
    const target = onLaptop ? laptopId : deviceId
    const sealedTo = onLaptop ? laptopEncryption : encryption
    const command = await sealAuthenticatedRelayCommand({
      workspaceId,
      targetDeviceId: target,
      commandId: `cmd_${crypto.randomUUID().replaceAll('-', '')}`,
      payloadType: 'device_request',
      payloadSchemaVersion: 1,
      issuedAt,
      expiresAt: '2026-10-30T12:05:00.000Z',
      plaintext: new TextEncoder().encode('{}'),
      recipient: { keyId: sealedTo.keyId, publicKey: sealedTo.publicKey },
      sender: { keyId: session.keyId, principalId, privateKey: session.privateKey },
      returnKey: await generateRelayEncryptionKeyPair(),
    })
    const opened = await openAuthenticatedRelayCommand({
      envelope: command,
      deviceId: target,
      workspaceId,
      keyring,
      recipient: sealedTo,
      replay: new InMemoryRelayReplayStore(),
      now,
    })
    const plaintext = new TextEncoder().encode(JSON.stringify(reply))
    const result = await sealAuthenticatedRelayResult({
      command: opened.header,
      payloadType: 'device_response',
      payloadSchemaVersion: 1,
      plaintext,
      device: { keyId: signer.keyId, principalId, privateKey: signer.privateKey },
      issuedAt,
      expiresAt: '2026-10-30T12:05:00.000Z',
    })
    return { operation, result, plaintext: encodeBase64Url(plaintext) }
  }
  const primary = { primaryDeviceId: deviceId, primarySigningPublicKey: machine.publicKey }
  return { keyring, answer, primary, session, laptop }
}

const check = (input: Partial<Parameters<typeof attestedLeadAnswers>[0]> & { answers: unknown }) =>
  attestedLeadAnswers({
    keyring: undefined,
    primary: null,
    deviceIds: new Set([deviceId, laptopId]),
    workspaceId,
    now,
    ...input,
  })

test('Adea records only answers the workspace machine signed, recently, with the presented text', async () => {
  const w = await world()
  const status = await w.answer('pi-durable.lead.status', {
    status: 200,
    body: { data: { ok: 1 } },
  })
  const answers = await check({ answers: [status], keyring: w.keyring, primary: w.primary })
  expect(answers?.deviceId).toBe(deviceId)
  expect(answers?.answers.get('pi-durable.lead.status')).toEqual({
    status: 200,
    body: { data: { ok: 1 } },
  })
  // A session that swaps the text the machine sealed is refused.
  const forged = {
    ...status,
    plaintext: encodeBase64Url(new TextEncoder().encode('{"status":200}')),
  }
  expect(await check({ answers: [forged], keyring: w.keyring, primary: w.primary })).toBeUndefined()
  // An answer the session signed itself is not the machine's.
  const own = await w.answer('pi-durable.lead.status', { status: 200, body: {} }, w.session)
  expect(await check({ answers: [own], keyring: w.keyring, primary: w.primary })).toBeUndefined()
  // A keyring another key signed cannot vouch for a machine Adea did not pair first.
  const other = await world()
  expect(
    await check({ answers: [status], keyring: w.keyring, primary: other.primary })
  ).toBeUndefined()
  // Stale answers, unknown machines and duplicate operations are refused.
  expect(
    await check({
      answers: [status],
      keyring: w.keyring,
      primary: w.primary,
      now: new Date('2026-10-30T12:02:01.000Z'),
    })
  ).toBeUndefined()
  expect(
    await check({ answers: [status], keyring: w.keyring, primary: w.primary, deviceIds: new Set() })
  ).toBeUndefined()
  expect(
    await check({ answers: [status, status], keyring: w.keyring, primary: w.primary })
  ).toBeUndefined()
})

test('a relayed refusal keeps only the agreed readiness reason', async () => {
  const call = relayedLeadCall(
    new Map([
      [
        'pi-durable.lead.prepare',
        {
          status: 409,
          body: {
            error: {
              code: 'PI_LEAD_MODEL_NOT_READY',
              class: 'conflict',
              retryable: false,
              details: { reasonCode: 'CREDENTIAL_MISSING' },
              message: 'provider text never crosses',
            },
          },
        },
      ],
      ['pi-durable.lead.status', { status: 500, body: { error: { code: 'INTERNAL_ERROR' } } }],
    ])
  )
  const refused = await call(
    'preparePiDurableLead',
    'pi-durable.lead.prepare',
    {},
    'execution:accept'
  ).catch((error) => error)
  expect(refused).toBeInstanceOf(LeadRuntimeRefusal)
  expect(refused.readinessReason).toBe('CREDENTIAL_MISSING')
  await expect(
    call('getPiDurableLeadStatus', 'pi-durable.lead.status', {}, 'execution:read')
  ).rejects.toThrow('RUNTIME_UNAVAILABLE')
  // No answer for a call is not a guess: it is unavailable.
  await expect(
    call('cancelPiDurableLead', 'pi-durable.lead.cancel', {}, 'execution:cancel')
  ).rejects.toThrow('RUNTIME_UNAVAILABLE')
})

test('answers about several children are kept per child and given to the call about that child', async () => {
  const w = await world()
  const first = `dlg_${'A'.repeat(26)}`
  const second = `dlg_${'B'.repeat(26)}`
  const about = async (delegationId: string) => ({
    ...(await w.answer('pi-durable.child.publication.current', {
      status: 200,
      body: { data: { delegationId } },
    })),
    delegationId,
  })
  const answers = await check({
    answers: [await about(first), await about(second)],
    keyring: w.keyring,
    primary: w.primary,
  })
  expect(answers?.answers.size).toBe(2)
  const call = relayedLeadCall(answers!.answers)
  const read = (delegationId: string) =>
    call(
      'getPiDurableChildPublication',
      'pi-durable.child.publication.current',
      { delegationId },
      'execution:read'
    ).catch((error: Error) => error.message)
  expect(await read(first)).not.toBe('RUNTIME_UNAVAILABLE')
  // A child the session brought no answer for is unavailable, not another child's answer.
  expect(await read(`dlg_${'C'.repeat(26)}`)).toBe('RUNTIME_UNAVAILABLE')
  // A label that is not a child is refused.
  const mislabeled = { ...(await about(first)), delegationId: 'dlg_x' }
  expect(
    await check({ answers: [mislabeled], keyring: w.keyring, primary: w.primary })
  ).toBeUndefined()
})

test('one step carries one machine: answers from a second machine never mix in', async () => {
  const w = await world()
  const status = await w.answer('pi-durable.lead.status', { status: 200, body: {} })
  const elsewhere = await w.answer('pi-durable.lead.progress', { status: 200, body: {} }, w.laptop)
  // Each machine's own answers attest, naming the machine that signed them.
  expect(
    (await check({ answers: [elsewhere], keyring: w.keyring, primary: w.primary }))?.deviceId
  ).toBe(laptopId)
  expect(
    await check({ answers: [status, elsewhere], keyring: w.keyring, primary: w.primary })
  ).toBeUndefined()
})
