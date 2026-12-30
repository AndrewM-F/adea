import { expect, test } from 'bun:test'
import { PublicContractFixtures } from '@adea-ai/contracts'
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
import {
  attestedLeadAnswers,
  LeadPublicationRefusal,
  publicationRefusalMatches,
  publicationRefusalFromAnswer,
  relayedLeadCall,
  withoutRelayTurnFields,
} from '../src/server/lead-turn-relay'
import { LeadRuntimeRefusal } from '../src/server/lead-runtime-refusal'
import { forgetVerifiedRelayKeyrings } from '../src/server/pi-device-relay-primary'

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
  return { keyring, answer, primary, session, laptop, machine }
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

test('a refusal id binds the exact workspace, dispatch, preparation and child', () => {
  const subject = {
    workspaceId,
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    preparationRef: `prep_${'b'.repeat(32)}`,
  }
  const lead = {
    code: 'PI_LEAD_PUBLICATION_REFUSED' as const,
    refusalId: 'sha256:abcc1f2ff62e8d01d83fc4995986abff063849c076b3aced9c1fa7e66db646b2',
  }
  const child = {
    code: 'PI_CHILD_PUBLICATION_REFUSED' as const,
    refusalId: 'sha256:65b0c8e23693ce74d48d5f23efa542bae075c75d8100c6affed109befc598f7c',
  }
  const delegationId = `dlg_${'0'.repeat(26)}`
  expect(publicationRefusalMatches(lead, subject)).toBe(true)
  expect(publicationRefusalMatches(child, { ...subject, delegationId })).toBe(true)
  expect(
    publicationRefusalMatches(lead, { ...subject, workspaceId: `wsp_${'1'.repeat(26)}` })
  ).toBe(false)
  expect(
    publicationRefusalMatches(lead, { ...subject, dispatchId: `dispatch_${'c'.repeat(32)}` })
  ).toBe(false)
  expect(
    publicationRefusalMatches(lead, { ...subject, preparationRef: `prep_${'c'.repeat(32)}` })
  ).toBe(false)
  expect(
    publicationRefusalMatches(child, { ...subject, delegationId: `dlg_${'1'.repeat(26)}` })
  ).toBe(false)
  expect(publicationRefusalMatches(child, subject)).toBe(false)
  expect(publicationRefusalMatches(lead, { ...subject, delegationId })).toBe(false)
})

test('a signed refusal replayed for another dispatch fails the subject match', async () => {
  const w = await world()
  const operation = 'pi-durable.lead.publication.current'
  const signed = await w.answer(operation, {
    status: 409,
    body: {
      error: {
        code: 'PI_LEAD_PUBLICATION_REFUSED',
        class: 'conflict',
        retryable: false,
        details: {
          reasonCode: 'RUN_NOT_COMPLETED',
          diagnostics: {
            refusalId: 'sha256:abcc1f2ff62e8d01d83fc4995986abff063849c076b3aced9c1fa7e66db646b2',
          },
        },
      },
    },
  })
  const attested = await check({ answers: [signed], keyring: w.keyring, primary: w.primary })
  const refusal = publicationRefusalFromAnswer(operation, attested!.answers.get(operation)!)!
  const subject = {
    workspaceId,
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    preparationRef: `prep_${'b'.repeat(32)}`,
  }
  expect(publicationRefusalMatches(refusal, subject)).toBe(true)
  expect(
    publicationRefusalMatches(refusal, { ...subject, dispatchId: `dispatch_${'c'.repeat(32)}` })
  ).toBe(false)
})

test('only attested final publication refusals retain bounded lead and child diagnostics', async () => {
  const w = await world()
  const refusalId = `sha256:${'a'.repeat(64)}`
  for (const [operation, code, method] of [
    [
      'pi-durable.lead.publication.current',
      'PI_LEAD_PUBLICATION_REFUSED',
      'getPiDurableLeadPublication',
    ],
    [
      'pi-durable.child.publication.current',
      'PI_CHILD_PUBLICATION_REFUSED',
      'getPiDurableChildPublication',
    ],
  ] as const) {
    const reply = await w.answer(operation, {
      status: 409,
      body: {
        error: {
          code,
          class: 'conflict',
          retryable: false,
          details: {
            reasonCode: 'RUN_NOT_COMPLETED',
            diagnostics: { refusalId, refusedAt: issuedAt },
          },
        },
      },
    })
    const attested = await check({ answers: [reply], keyring: w.keyring, primary: w.primary })
    expect(publicationRefusalFromAnswer(operation, attested!.answers.get(operation)!)).toEqual({
      code,
      reasonCode: 'RUN_NOT_COMPLETED',
      refusalId,
      refusedAt: issuedAt,
    })
    const call = relayedLeadCall(attested!.answers)
    await expect(call(method, operation, {}, 'execution:read')).rejects.toBeInstanceOf(
      LeadPublicationRefusal
    )
    expect(
      publicationRefusalFromAnswer(operation, { status: 503, body: { error: { code } } })
    ).toBeUndefined()
    await expect(
      relayedLeadCall(new Map([[operation, { status: 503, body: { error: { code } } }]]))(
        method,
        operation,
        {},
        'execution:read'
      )
    ).rejects.toThrow('RUNTIME_UNAVAILABLE')
    expect(
      publicationRefusalFromAnswer(operation, {
        status: 409,
        body: { error: { code, details: { reasonCode: 'bad', diagnostics: { refusalId } } } },
      })
    ).toBeUndefined()
  }
})

test('Adea records only answers the workspace machine signed, recently, with the presented text', async () => {
  const w = await world()
  const status = await w.answer('pi-durable.lead.status', {
    status: 200,
    body: { data: { ok: 1 } },
  })
  const answers = await check({ answers: [status], keyring: w.keyring, primary: w.primary })
  expect(answers?.deviceId).toBe(deviceId)
  expect(answers?.evidence.get('pi-durable.lead.status')).toEqual({
    result: status.result,
    plaintext: status.plaintext,
  })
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

test('a repeated relay poll reuses the verified stored keyring without weakening attestation', async () => {
  forgetVerifiedRelayKeyrings()
  const w = await world()
  const status = await w.answer('pi-durable.lead.status', {
    status: 200,
    body: { data: { ok: 1 } },
  })
  const subtle = crypto.subtle
  const original = subtle.verify
  let verifies = 0
  subtle.verify = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto['verify']>) {
    verifies += 1
    return original.apply(this, args)
  } as SubtleCrypto['verify']
  try {
    verifies = 0
    const first = await check({ answers: [status], keyring: w.keyring, primary: w.primary })
    expect(first?.deviceId).toBe(deviceId)
    // The first step verifies the keyring and then the machine's answer.
    expect(verifies).toBe(2)

    // Each relay step carries a fresh parse of the stored keyring. The verified keyring is reused
    // by its bytes, anchor and workspace, so only the answer's own signature is checked again.
    verifies = 0
    const again = await check({
      answers: [status],
      keyring: structuredClone(w.keyring),
      primary: w.primary,
    })
    expect(again).toEqual(first)
    expect(verifies).toBe(1)

    // A new keyring revision has new bytes and is verified on its own.
    const { signature: _signature, ...body } = structuredClone(w.keyring)
    const revised = await signAuthorizedSenderKeyring({ ...body, revision: 3 }, w.machine)
    verifies = 0
    expect(
      (await check({ answers: [status], keyring: revised, primary: w.primary }))?.deviceId
    ).toBe(deviceId)
    expect(verifies).toBe(2)

    // Tampered bytes fail closed, and do not poison the cached answer for the valid keyring.
    const tampered = JSON.parse(JSON.stringify(w.keyring))
    tampered.entries[0].approvedAt = '2026-10-30T10:00:01.000Z'
    verifies = 0
    expect(
      await check({ answers: [status], keyring: tampered, primary: w.primary })
    ).toBeUndefined()
    expect(verifies).toBe(1)
    verifies = 0
    expect(await check({ answers: [status], keyring: w.keyring, primary: w.primary })).toEqual(
      first
    )
    expect(verifies).toBe(1)
  } finally {
    subtle.verify = original
  }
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

test('retained refusal proof excludes unsigned envelope extras and rejects extra plaintext', async () => {
  const w = await world()
  const operation = 'pi-durable.lead.publication.current'
  const reply = {
    status: 409,
    body: {
      contractVersion: { major: 3, minor: 0 },
      requestId: `req_${'0'.repeat(26)}`,
      correlation: { traceId: `trc_${'0'.repeat(26)}` },
      meta: { requestId: 'req-1', correlationId: 'req-1' },
      error: {
        code: 'PI_LEAD_PUBLICATION_REFUSED',
        class: 'conflict',
        retryable: false,
        source: 'workflow',
        message: 'Lead publication was refused for good',
        details: {
          reasonCode: 'RUN_NOT_COMPLETED',
          diagnostics: { refusalId: `sha256:${'a'.repeat(64)}`, refusedAt: issuedAt },
        },
      },
    },
  }
  const signed = await w.answer(operation, reply)
  const decorated = { ...signed, result: { ...signed.result, extra: 'private-data' } }
  expect(
    await check({ answers: [decorated], keyring: w.keyring, primary: w.primary })
  ).toBeUndefined()
  const accepted = await check({ answers: [signed], keyring: w.keyring, primary: w.primary })
  expect(accepted?.evidence.has(operation)).toBe(true)
  const unsafe = await w.answer(operation, { ...reply, extra: 'private-data' })
  const rejected = await check({ answers: [unsafe], keyring: w.keyring, primary: w.primary })
  expect(rejected?.answers.has(operation)).toBe(true)
  expect(rejected?.evidence.has(operation)).toBe(false)
  const unsafeDetails = await w.answer(operation, {
    ...reply,
    body: {
      ...reply.body,
      error: {
        ...reply.body.error,
        details: { ...reply.body.error.details, extra: 'private-data' },
      },
    },
  })
  const rejectedDetails = await check({
    answers: [unsafeDetails],
    keyring: w.keyring,
    primary: w.primary,
  })
  expect(rejectedDetails?.evidence.has(operation)).toBe(false)
  const unsafeMessage = await w.answer(operation, {
    ...reply,
    body: { ...reply.body, error: { ...reply.body.error, message: 'private-data' } },
  })
  const rejectedMessage = await check({
    answers: [unsafeMessage],
    keyring: w.keyring,
    primary: w.primary,
  })
  expect(rejectedMessage?.evidence.has(operation)).toBe(false)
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

test('only a refusal consumed by the requested child call is eligible for retention', async () => {
  const first = `dlg_${'A'.repeat(26)}`
  const extra = `dlg_${'B'.repeat(26)}`
  const operation = 'pi-durable.child.publication.current'
  const answer = {
    status: 409,
    body: {
      error: {
        code: 'PI_CHILD_PUBLICATION_REFUSED',
        class: 'conflict',
        retryable: false,
        details: {
          reasonCode: 'RUN_NOT_COMPLETED',
          diagnostics: { refusalId: `sha256:${'a'.repeat(64)}` },
        },
      },
    },
  }
  const consumed = new Set<string>()
  const call = relayedLeadCall(
    new Map([
      [`${operation}#${first}`, answer],
      [`${operation}#${extra}`, answer],
    ]),
    (key) => consumed.add(key)
  )
  await expect(
    call('getPiDurableChildPublication', operation, { delegationId: first }, 'execution:read')
  ).rejects.toBeInstanceOf(LeadPublicationRefusal)
  expect([...consumed]).toEqual([`${operation}#${first}`])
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

test('a relayed v10.18.2 prepare and receipt with the turn’s conversation pass the SDK schema', async () => {
  // Dec 20 omarchy run: the pinned Pi host adds the turn's `conversationRef` to every lead answer
  // for that turn, and the SDK's strict schemas read it as RUNTIME_RESPONSE_INVALID.
  const { contractVersion, requestId, correlation } = PublicContractFixtures.request
  const intentId = crypto.randomUUID()
  const conversationRef = `conv_${'c'.repeat(64)}`
  const binding = {
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
  }
  const expiresAt = '2099-01-01T00:05:00.000Z'
  const prepared = {
    schemaVersion: 'pi-lead-preparation/v1',
    preparationRef: `prep_${'a'.repeat(32)}`,
    intentId,
    ...binding,
    funding: {
      schemaVersion: 'model-funding-display/v1',
      workspaceId,
      ...binding,
      state: 'ready',
      provider: 'openai',
      providerModel: 'gpt-5',
      accountRef: 'acct_1',
      authKind: 'api_key',
      fundingSource: 'byo_api',
      authorizationRef: 'auth_1',
      fundingOwner: {
        ownerRef: 'owner_1',
        kind: 'provider_account',
        displayName: 'Owner',
        revision: 1,
        evidenceRef: 'ev_1',
      },
      authorityRevision: 1,
      expiresAt,
    },
    expiresAt,
    replayed: false,
    conversationRef,
  }
  const receipt = {
    schemaVersion: 'pi-lead-dispatch/v1',
    dispatchId: `dispatch_${'b'.repeat(32)}`,
    intentId,
    executionId: binding.executionId,
    attemptId: binding.attemptId,
    runtimeSessionId: `ses_${'0'.repeat(26)}`,
    state: 'running',
    replayed: false,
    conversationRef,
    conversationProjectId: 'proj_1',
  }
  const envelope = (data: Record<string, unknown>) => ({
    status: 200,
    body: { contractVersion, requestId, correlation, data },
  })
  const call = relayedLeadCall(
    new Map([
      ['pi-durable.lead.prepare', envelope(prepared)],
      ['pi-durable.lead.dispatch', envelope(receipt)],
      ['pi-durable.lead.status', envelope({ ...receipt, conversationRef: 7, extra: true })],
    ])
  )
  const parsed = (await call(
    'preparePiDurableLead',
    'pi-durable.lead.prepare',
    {},
    'execution:accept'
  )) as { data: Record<string, unknown> }
  expect(parsed.data.preparationRef).toBe(prepared.preparationRef)
  expect(parsed.data).not.toHaveProperty('conversationRef')
  const dispatched = (await call(
    'dispatchPiDurableLead',
    'pi-durable.lead.dispatch',
    {},
    'execution:accept'
  )) as { data: Record<string, unknown> }
  expect(dispatched.data.dispatchId).toBe(receipt.dispatchId)
  // Only the relay's own turn fields are dropped: anything else is still refused.
  await expect(
    call('getPiDurableLeadStatus', 'pi-durable.lead.status', {}, 'execution:read')
  ).rejects.toThrow('RUNTIME_RESPONSE_INVALID')
  // Without them the answer is passed on as it came.
  const plain = { data: { intentId } }
  expect(withoutRelayTurnFields(plain)).toBe(plain)
  expect(withoutRelayTurnFields(null)).toBeNull()
})

test('a status read keeps its memory proposals for the session, not for the SDK check', () => {
  const memoryProposals = { ckv: 1, nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'sealed' }
  const body = {
    contractVersion: 'v',
    data: { intentId: 'intent', state: 'completed', memoryProposals },
  }
  const stripped = withoutRelayTurnFields(body) as { data: Record<string, unknown> }
  expect(stripped.data).toEqual({ intentId: 'intent', state: 'completed' })
  // The answer the session relayed is left as it came; only the copy checked against the SDK drops it.
  expect(body.data.memoryProposals).toBe(memoryProposals)
})
