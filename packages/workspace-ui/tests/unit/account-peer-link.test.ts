import { afterEach, expect, setSystemTime, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { unwrapPeerAnswer, type PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

import { createAccountPeerLink, type MachineRelaySession } from '../../src/machine-relay'

const studio = `rnr_${'1'.repeat(26)}`
const studioKey = `dpk_${'d'.repeat(32)}`
const keyring = {
  keyringVersion: 1,
  revision: 3,
  primaryDeviceId: studio,
  primarySigningKeyId: studioKey,
  entries: [
    { kind: 'device', deviceId: studio, senderKeyId: studioKey },
    { kind: 'session', senderKeyId: 'own-key' },
  ],
}
const session = {
  pinned: async () => true,
  approval: async () => ({ state: 'approved', keyring }),
  keptKeyring: async () => null,
  identity: async () => ({ keyId: 'own-key', fingerprint: 'own' }),
  sealCommand: async () => ({
    envelope: { sealed: true },
    open: async (result: unknown) => {
      if (result === null) throw new Error('RELAY_RESULT_INVALID')
      return new TextEncoder().encode(JSON.stringify(result))
    },
  }),
} as unknown as MachineRelaySession

/** A window's relay route to one online machine, whose relay answers each request with `post`. */
function link(
  post: () => Promise<Response>,
  nodes?: () => Promise<unknown>,
  own = session,
  onPath?: (path: string) => void
) {
  const sent: unknown[] = []
  const client = {
    listRuntimeNodes:
      nodes ??
      (async () => ({
        nodes: [
          {
            id: 'studio',
            controlPlaneRuntimeNodeRefId: studio,
            displayName: 'Studio',
            pairingState: 'paired',
          },
        ],
      })),
    relayJson: async () => ({
      machines: [{ deviceId: studio, online: true, lastSeenAt: '2026-12-25T00:00:00.000Z' }],
    }),
    relayEnvelope: async (path: string, envelope: unknown) => {
      onPath?.(path)
      sent.push(envelope)
      return post()
    },
  } as unknown as AgentHqApiClient
  return { sent, opened: createAccountPeerLink({ client, workspaceId: 'ws', session: own }) }
}

const create: PeerDevRequest = { v: 1, operation: 'dev.session.create', body: { projectId: 'p' } }
const list: PeerDevRequest = { v: 1, operation: 'dev.session.list', body: {} }

function read(answer: PeerDevAnswer, operation: string): unknown {
  try {
    return unwrapPeerAnswer(answer, operation, 'Studio')
  } catch (error) {
    return error
  }
}

const lostAnswers: readonly (readonly [string, () => Promise<Response>])[] = [
  ['the connection dropped', async () => Promise.reject(new TypeError('Failed to fetch'))],
  [
    'the machine dropped off while it worked',
    async () => Response.json({ code: 'RELAY_UNAVAILABLE' }, { status: 502 }),
  ],
  ['Adea answered with a page', async () => new Response('<html>', { status: 520 })],
  ['the answer was cut off', async () => new Response('{"sta', { status: 200 })],
]

for (const [why, post] of lostAnswers)
  test(`a change whose answer was lost is not offered as one to repeat: ${why}`, async () => {
    const { opened, sent } = link(post)
    const answer = await (await opened).send('account:studio', create)
    expect(answer).toMatchObject({ kind: 'refused', reason: 'outcome_unknown' })
    expect(read(answer, create.operation)).toEqual({
      code: 'remote_unavailable',
      retryable: false,
      message: 'Check the session on Studio before retrying. ADEA could not confirm the result.',
    })
    // Only the same sealed request is ever posted again: the machine runs it once.
    expect(new Set(sent.map((envelope) => JSON.stringify(envelope))).size).toBe(1)
    // A read changed nothing there, so it is simply asked again.
    const lost = await (await opened).send('account:studio', list)
    expect(read(lost, list.operation)).toMatchObject({ retryable: true })
  }, 15_000)

test('a request the machine refused before running it can be sent again', async () => {
  const { opened } = link(async () => new Response('', { status: 503 }))
  const answer = await (await opened).send('account:studio', create)
  expect(answer).toMatchObject({ kind: 'refused', reason: 'unreachable' })
  expect(read(answer, create.operation)).toMatchObject({ retryable: true })
})

test('a list of machines that could not be read is not a machine that ended control', async () => {
  const { opened, sent } = link(
    async () => Response.json({ status: 200, body: {} }),
    async () => Promise.reject(new TypeError('Failed to fetch'))
  )
  const answer = await (await opened).send('account:studio', create)
  expect(answer).toEqual({ kind: 'refused', reason: 'unreachable', code: 'RELAY_UNAVAILABLE' })
  expect(sent).toHaveLength(0)
})

test('a call reads the keyring only when the relay says there is a newer one', async () => {
  let reads = 0
  let scope: 'content' | undefined
  const kept = () => ({
    ...keyring,
    entries: keyring.entries.map((entry) =>
      entry.kind === 'session' && scope ? { ...entry, scope } : entry
    ),
  })
  const paths: string[] = []
  let answers: Response[] = []
  const { opened } = link(
    async () => answers.shift() ?? Response.json({ status: 200, body: {} }),
    undefined,
    {
      ...session,
      approval: async () => {
        reads += 1
        return { state: 'approved', keyring: kept() }
      },
      keptKeyring: async () => kept(),
    } as unknown as MachineRelaySession,
    (path) => paths.push(path)
  )
  const peers = await opened
  await peers.machines()
  reads = 0
  expect(await peers.send('account:studio', list)).toMatchObject({ kind: 'answered' })
  expect(reads).toBe(0)
  expect(paths.at(-1)).toContain('keyring=3')

  // A revocation since: refused unsent, read again, and sealed anew.
  answers = [Response.json({ code: 'RELAY_KEYRING_STALE' }, { status: 409 })]
  expect(await peers.send('account:studio', list)).toMatchObject({ kind: 'answered' })
  expect(reads).toBe(1)
  expect(paths.at(-1)).not.toContain('keyring=')

  // A session that may only read history sends nothing under a kept keyring either.
  scope = 'content'
  const sent = paths.length
  expect(await peers.send('account:studio', list)).toMatchObject({ kind: 'refused' })
  expect(paths).toHaveLength(sent)
})

afterEach(() => {
  setSystemTime()
})

test('machines stay listed while Adea cannot be asked for them', async () => {
  let failure: Error | undefined
  const { opened } = link(
    async () => Response.json({ status: 200, body: {} }),
    async () => {
      if (failure) throw failure
      return {
        nodes: [
          {
            id: 'studio',
            controlPlaneRuntimeNodeRefId: studio,
            displayName: 'Studio',
            pairingState: 'paired',
          },
        ],
      }
    }
  )
  const peers = await opened
  const listed = await peers.machines()
  expect(listed).toHaveLength(1)
  failure = new TypeError('Failed to fetch')
  setSystemTime(new Date(Date.now() + 60_000))
  expect(await peers.machines()).toEqual(listed)
  // Adea answering that this window may not read them is no outage: they go.
  failure = Object.assign(new Error('forbidden'), { status: 403 })
  expect(await peers.machines()).toEqual([])
})
