// The device-sync route (adea-ai/adea#1864) end to end in the worker: the keyring-signed request
// is checked, then forwarded to a Control Plane double under the scoped service credential. Covers
// the forwarded body, a revoked key refused with 403 before anything is forwarded, a foreign
// workspace and a stale signature refused, a Control Plane refusal mapped to its code, and that no
// body field reaches a log line or a response on any of those paths.
//
// One seam is injected: `relayAccess` (sign-in, workspace authorization and the Control Plane scope
// lookup, each covered by its own suite) answers a fixed member. The keyring, the primary device,
// the credential signer and the Control Plane client are the production code. No database is used.
//
//   bun test --conditions=react-server apps/web/test/integration/device-sync-route.test.ts
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { describe, expect, mock, test } from 'bun:test'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { signSyncRequest, SYNC_REQUEST_HEADER } from '@adea-ai/runtime-gateway-protocol/device-sync'

import * as relayRoutes from '../../src/server/pi-device-relay-routes'
import { deviceSyncProblems } from '../contracts/device-sync-encoded'

const ADEA_WORKSPACE = '00000000-0000-4000-8000-000000000000'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const DEVICE = `rnr_${'2'.repeat(26)}`
const PRINCIPAL = 'user:00000000-0000-4000-8000-00000000000a'
const ORIGIN = 'https://control-plane.example'
const ISSUED = '2026-10-31T12:00:00.000Z'
const NOW = Date.parse('2026-10-31T12:00:30.000Z')
const CANARY = 'canary-sync-5d1e'
const OBJECT = `sob_${'c'.repeat(32)}`
const SHA = `sha256:${'b'.repeat(64)}`

mock.module(
  '../../src/server/pi-device-relay-routes',
  withNativeAuthorityPorts(() => ({
    ...relayRoutes,
    relayAccess: async (_request: Request, workspaceId: string) =>
      workspaceId === ADEA_WORKSPACE
        ? {
            resolution: {
              clearTemporaryCredential: false,
              principal: { kind: 'user', userId: PRINCIPAL.slice('user:'.length) },
              sessionRotated: false,
              temporary: false,
            },
            namespace: {},
            workspaceId: CP_WORKSPACE,
            principalId: PRINCIPAL,
          }
        : Response.json({ code: 'workspace_unavailable' }, { status: 404 }),
  }))
)

const { handleDeviceSync } = await import('../../src/server/device-sync-routes')

async function signingKeyPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64')}\n-----END PRIVATE KEY-----\n`
}

async function world() {
  const machine = await generateRelaySigningKeyPair('device')
  const session = await generateRelaySigningKeyPair('session')
  const keyring = (revision: number, revokedAt?: string) =>
    signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE,
        revision,
        issuedAt: ISSUED,
        primaryDeviceId: DEVICE,
        primarySigningKeyId: machine.keyId,
        entries: [
          {
            senderKeyId: machine.keyId,
            kind: 'device',
            principalId: PRINCIPAL,
            deviceId: DEVICE,
            signingPublicKey: machine.publicKey,
            approvedAt: ISSUED,
          },
          {
            senderKeyId: session.keyId,
            kind: 'session',
            principalId: PRINCIPAL,
            signingPublicKey: session.publicKey,
            approvedAt: ISSUED,
            ...(revokedAt ? { revokedAt } : {}),
          },
        ],
      },
      machine
    )
  const environment = {
    CONTROL_PLANE_ORIGIN: ORIGIN,
    CONTROL_PLANE_SIGNING_ISSUER: 'https://adea.example/control-plane',
    CONTROL_PLANE_SIGNING_KEY: await signingKeyPem(),
    CONTROL_PLANE_SIGNING_KEY_ID: 'adea-web-test-signer',
  }
  return { machine, session, keyring, environment }
}

type Forwarded = Readonly<{ path: string; body: Record<string, unknown> }>

/** A Control Plane double: answers each path with `answer`, echoing the response identity. */
function controlPlane(answer: (path: string) => Response) {
  const forwarded: Forwarded[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    forwarded.push({ path: url.pathname, body })
    const response = answer(url.pathname)
    const payload = (await response.json()) as Record<string, unknown>
    return Response.json(
      {
        contractVersion: body.contractVersion,
        requestId: body.requestId,
        correlation: body.correlation,
        ...payload,
      },
      { status: response.status }
    )
  }) as typeof fetch
  return { fetchImpl, forwarded }
}

async function send(
  setup: Awaited<ReturnType<typeof world>>,
  options: {
    action: string
    payload: unknown
    keyring: unknown
    workspaceId?: string
    signedAt?: number
    answer?: (path: string) => Response
    /** The rate budget's answer; within budget by default. */
    limited?: Readonly<{ retryAfterSeconds?: number }>
    /** The session key signs unless this says the machine (the primary) does. */
    signer?: 'machine' | 'session'
    environment?: Readonly<Record<string, string>>
  }
) {
  const workspaceId = options.workspaceId ?? ADEA_WORKSPACE
  const path = `/api/v1/workspaces/${workspaceId}/sync/${options.action}`
  const body = new TextEncoder().encode(JSON.stringify(options.payload))
  const header = await signSyncRequest({
    key: options.signer === 'machine' ? setup.machine : setup.session,
    method: 'POST',
    path,
    body,
    now: new Date(options.signedAt ?? NOW),
  })
  const cp = controlPlane(options.answer ?? (() => Response.json({ data: {} })))
  const response = await handleDeviceSync(
    new Request(`https://octy.example${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SYNC_REQUEST_HEADER]: header },
      body,
    }),
    { workspaceId, action: options.action },
    {
      now: () => NOW,
      takeRateToken: async () => options.limited ?? null,
      readKeyring: async () => options.keyring,
      readPrimary: async () => ({
        primaryDeviceId: DEVICE,
        primarySigningPublicKey: setup.machine.publicKey,
      }),
      hop: {
        environment: { ...setup.environment, ...options.environment },
        fetch: cp.fetchImpl,
      },
    }
  )
  return { response, forwarded: cp.forwarded }
}

/** Runs `body` with every console method captured; returns the joined lines. */
async function captured(body: () => Promise<void>): Promise<string> {
  const lines: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
  const saved = methods.map((method) => console[method])
  for (const method of methods)
    console[method] = (...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '))
    }
  try {
    await body()
  } finally {
    methods.forEach((method, index) => {
      console[method] = saved[index]!
    })
  }
  return lines.join('\n')
}

const upload = { objectId: OBJECT, size: 600, ciphertextSha256: SHA }
const emptyPage = () => Response.json({ data: { entries: [], headSeq: 0 } })

describe('device sync route', () => {
  test('forwards the checked body under the scoped credential and returns the answer', async () => {
    const setup = await world()
    const { response, forwarded } = await send(setup, {
      action: 'uploads',
      payload: upload,
      keyring: await setup.keyring(2),
      answer: () =>
        Response.json({
          data: { objectId: OBJECT, url: 'https://r2.example/put', headers: {}, expiresAt: ISSUED },
        }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toMatchObject({ objectId: OBJECT })
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]!.body.workspaceId).toBe(CP_WORKSPACE)
    expect(JSON.stringify(forwarded[0]!.body)).toContain(setup.session.keyId)
  })

  test('every write and read answer parses with the client schema on the live route', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    const entryId = `sen_${'e'.repeat(32)}`
    const cases = [
      {
        action: 'uploads',
        payload: upload,
        answer: 'upload',
        data: { objectId: OBJECT, url: 'https://r2.example/put', headers: {}, expiresAt: ISSUED },
      },
      {
        action: 'commits',
        payload: { objectId: OBJECT },
        answer: 'commit',
        data: { objectId: OBJECT, size: 600 },
      },
      {
        action: 'downloads',
        payload: { objectIds: [OBJECT] },
        answer: 'download',
        data: { downloads: [], missing: [OBJECT], expiresAt: ISSUED },
      },
      {
        action: 'releases',
        payload: { objectIds: [OBJECT] },
        answer: 'release',
        data: { released: 1 },
      },
      {
        action: 'append',
        payload: {
          entries: [
            {
              entryId,
              authorKeyId: setup.session.keyId,
              objectIds: [OBJECT],
              ckv: 1,
              nonce: 'AAAAAAAAAAAAAAAA',
              ciphertext: 'AAAA',
              signature: 'S'.repeat(86),
            },
          ],
        },
        answer: 'append',
        data: { entries: [] },
      },
      { action: 'usage', payload: {}, answer: 'usage', data: { usedBytes: 0, quotaBytes: 1 } },
      {
        action: 'register',
        payload: { entryId, throughSeq: 1, prevEntryId: null },
        answer: 'register',
        data: { entryId, seq: 5, throughSeq: 1, prevEntryId: null },
        signer: 'machine' as const,
      },
    ] as const
    for (const item of cases) {
      const { response, forwarded } = await send(setup, {
        action: item.action,
        payload: item.payload,
        keyring,
        ...('signer' in item ? { signer: item.signer } : {}),
        answer: () => Response.json({ data: item.data }),
      })
      expect(response.status).toBe(200)
      expect(forwarded).toHaveLength(1)
      const body: unknown = await response.json()
      expect(deviceSyncProblems(item.answer, body)).toEqual([])
    }
  })

  test('a revoked key gets 403 on its next request, and nothing is forwarded', async () => {
    const setup = await world()
    const before = await send(setup, {
      action: 'usage',
      payload: {},
      keyring: await setup.keyring(2),
      answer: () => Response.json({ data: { usedBytes: 0, quotaBytes: 1 } }),
    })
    expect(before.response.status).toBe(200)
    const after = await send(setup, {
      action: 'usage',
      payload: {},
      keyring: await setup.keyring(3, new Date(NOW).toISOString()),
    })
    expect(after.response.status).toBe(403)
    expect(await after.response.json()).toEqual({ code: 'SYNC_AUTHOR_REVOKED' })
    expect(after.forwarded).toHaveLength(0)
  })

  test('a stale signature, a foreign workspace and an unknown action are refused unforwarded', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    const stale = await send(setup, {
      action: 'uploads',
      payload: upload,
      keyring,
      signedAt: NOW - 301_000,
    })
    expect(stale.response.status).toBe(401)
    expect(await stale.response.json()).toEqual({ code: 'SYNC_REQUEST_EXPIRED' })
    const foreign = await send(setup, {
      action: 'uploads',
      payload: upload,
      keyring,
      workspaceId: '00000000-0000-4000-8000-0000000000ff',
    })
    expect(foreign.response.status).toBe(404)
    const unknown = await send(setup, { action: 'keyring', payload: {}, keyring })
    expect(unknown.response.status).toBe(404)
    for (const refused of [stale, foreign, unknown]) expect(refused.forwarded).toHaveLength(0)
  })

  test('a Control Plane refusal comes back as its code only', async () => {
    const setup = await world()
    const { response } = await send(setup, {
      action: 'uploads',
      payload: upload,
      keyring: await setup.keyring(2),
      answer: () =>
        Response.json(
          {
            error: {
              class: 'conflict',
              code: 'SYNC_QUOTA_EXCEEDED',
              message: `quota for ${CANARY}`,
              retryable: false,
              source: 'policy',
            },
          },
          { status: 409 }
        ),
    })
    expect(response.status).toBe(409)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ code: 'SYNC_QUOTA_EXCEEDED' })
    expect(text).not.toContain(CANARY)
  })

  test('no body field reaches a log line or a response on any path', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    const revoked = await setup.keyring(3, ISSUED)
    const sealed = Buffer.from(`${CANARY}-sealed`).toString('base64url')
    const entry = {
      entryId: `sen_${'e'.repeat(32)}`,
      authorKeyId: setup.session.keyId,
      objectIds: [OBJECT],
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: sealed,
      signature: 'S'.repeat(86),
    }
    const answers: string[] = []
    const lines = await captured(async () => {
      for (const [payload, ring, answer] of [
        [{ entries: [entry] }, keyring, () => Response.json({ data: { entries: [] } })],
        [{ entries: [entry] }, revoked, undefined],
        [{ entries: [{ ...entry, path: `${CANARY}/notes.txt` }] }, keyring, undefined],
        [
          { entries: [entry] },
          keyring,
          () =>
            Response.json(
              {
                error: {
                  class: 'conflict',
                  code: 'SYNC_OBJECT_NOT_COMMITTED',
                  message: `object ${OBJECT} for ${CANARY}`,
                  retryable: false,
                  source: 'policy',
                },
              },
              { status: 409 }
            ),
        ],
        [{ entries: [entry] }, keyring, () => new Response('upstream down', { status: 502 })],
      ] as const) {
        const { response } = await send(setup, {
          action: 'append',
          payload,
          keyring: ring,
          ...(answer ? { answer } : {}),
        })
        answers.push(await response.text())
      }
    })
    for (const text of [lines, ...answers]) {
      expect(text).not.toContain(CANARY)
      expect(text).not.toContain(sealed)
      expect(text).not.toContain(OBJECT)
    }
  })

  test('past the account budget a call gets 429 SYNC_RATE_LIMITED with retry-after, and nothing is forwarded', async () => {
    const setup = await world()
    const { response, forwarded } = await send(setup, {
      action: 'uploads',
      payload: upload,
      keyring: await setup.keyring(2),
      limited: { retryAfterSeconds: 17 },
    })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('17')
    expect(await response.json()).toEqual({ code: 'SYNC_RATE_LIMITED' })
    expect(forwarded).toEqual([])
  })

  test('checkpoint and ack name the verified reader; log/read names it only when enabled', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    const checkpoint = await send(setup, {
      action: 'checkpoint',
      payload: {},
      keyring,
      answer: () =>
        Response.json({ data: { checkpoint: null, previous: null, floorSeq: 0, headSeq: 4 } }),
    })
    expect(checkpoint.response.status).toBe(200)
    expect(deviceSyncProblems('checkpoint', await checkpoint.response.clone().json())).toEqual([])
    expect(checkpoint.forwarded[0]!.path).toBe('/v1/device-sync/log/checkpoint')
    expect(checkpoint.forwarded[0]!.body.parameters).toEqual({ readerKeyId: setup.session.keyId })
    const ack = await send(setup, {
      action: 'ack',
      payload: { appliedSeq: 4 },
      keyring,
      answer: () => Response.json({ data: { appliedSeq: 4 } }),
    })
    expect(ack.response.status).toBe(200)
    expect(deviceSyncProblems('ack', await ack.response.clone().json())).toEqual([])
    expect(ack.forwarded[0]!.path).toBe('/v1/device-sync/log/ack')
    expect(ack.forwarded[0]!.body.payload).toEqual({
      appliedSeq: 4,
      readerKeyId: setup.session.keyId,
    })
    // Off by default: a Control Plane from before compaction refuses the field on log/read.
    const read = await send(setup, {
      action: 'log',
      payload: { afterSeq: 0 },
      keyring,
      answer: emptyPage,
    })
    expect(read.response.status).toBe(200)
    expect(deviceSyncProblems('log', await read.response.clone().json())).toEqual([])
    expect(read.forwarded[0]!.body.parameters).toEqual({ afterSeq: 0 })
    const named = await send(setup, {
      action: 'log',
      payload: { afterSeq: 0 },
      keyring,
      answer: emptyPage,
      environment: { DEVICE_SYNC_READER_KEY_ID: 'enabled' },
    })
    expect(named.forwarded[0]!.body.parameters).toEqual({
      afterSeq: 0,
      readerKeyId: setup.session.keyId,
    })
  })

  test('only the primary registers a checkpoint; anyone else gets 403 unforwarded', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    const payload = { entryId: `sen_${'e'.repeat(32)}`, throughSeq: 4, prevEntryId: null }
    const refused = await send(setup, { action: 'register', payload, keyring })
    expect(refused.response.status).toBe(403)
    expect(await refused.response.json()).toEqual({ code: 'SYNC_AUTHOR_NOT_PRIMARY' })
    expect(refused.forwarded).toEqual([])
    const registered = await send(setup, {
      action: 'register',
      payload,
      keyring,
      signer: 'machine',
      answer: () => Response.json({ data: { ...payload, seq: 5 } }),
    })
    expect(registered.response.status).toBe(200)
    expect(registered.forwarded[0]!.path).toBe('/v1/device-sync/log/checkpoint/register')
    expect(registered.forwarded[0]!.body.payload).toEqual({
      ...payload,
      authorKeyId: setup.machine.keyId,
    })
  })

  test('a Control Plane without the compaction routes answers them as unavailable', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    // A Control Plane from before compaction (CP !84) has no such route: answered by the
    // framework without the request's identity, or as a correlated not-found. Either way the
    // client sees 503 CONTROL_PLANE_UNAVAILABLE, and a worker from before these actions answers
    // 404; clients read both as "no checkpoints here" (device-sync.ts).
    const unknownRoute = await send(setup, {
      action: 'ack',
      payload: { appliedSeq: 1 },
      keyring,
      answer: () => Response.json({ statusCode: 404, message: 'Cannot POST' }, { status: 404 }),
    })
    const notFound = await send(setup, {
      action: 'checkpoint',
      payload: {},
      keyring,
      answer: () =>
        Response.json(
          {
            error: {
              class: 'not_found',
              code: 'NOT_FOUND',
              message: 'no route',
              retryable: false,
              source: 'policy',
            },
          },
          { status: 404 }
        ),
    })
    for (const { response } of [unknownRoute, notFound]) {
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ code: 'CONTROL_PLANE_UNAVAILABLE' })
    }
  })

  test('the compaction actions draw from the same budget as every other call', async () => {
    const setup = await world()
    const keyring = await setup.keyring(2)
    for (const [action, payload] of [
      ['checkpoint', {}],
      ['register', { entryId: `sen_${'e'.repeat(32)}`, throughSeq: 1, prevEntryId: null }],
      ['ack', { appliedSeq: 1 }],
    ] as const) {
      const { response, forwarded } = await send(setup, {
        action,
        payload,
        keyring,
        signer: 'machine',
        limited: { retryAfterSeconds: 5 },
      })
      expect(response.status).toBe(429)
      expect(forwarded).toEqual([])
    }
  })
})
