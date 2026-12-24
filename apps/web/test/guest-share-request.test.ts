import { describe, expect, test } from 'bun:test'

import {
  guestSha256Hex,
  newGuestShareSecret,
  openGuestText,
  sealGuestText,
} from '@adea-ai/api-client/guest-shares'
import type { GuestFeedbackRecord, GuestSharePolicyRecord, GuestShareRecord } from '@adea-ai/db'

import {
  type GuestShareStore,
  guestFeedbackDecisionResponse,
  guestShareCreateResponse,
  guestShareFeedbackListResponse,
  guestShareFeedbackResponse,
  guestLinkOrigin,
  guestShareListResponse,
  guestShareOpenResponse,
  guestSharePolicyResponse,
  guestSharePolicyUpdateResponse,
  guestShareRevokeResponse,
  guestAddressBucket,
  guestSharesEnabled,
  guestShareWriteRefusal,
} from '../src/server/guest-share-request'
import type { WorkspacePrincipalResolution } from '../src/server/workspace-principal'

const owner: WorkspacePrincipalResolution = {
  clearTemporaryCredential: false,
  principal: { kind: 'user', userId: 'u-owner' },
  sessionRotated: false,
  temporary: false,
}
const stranger: WorkspacePrincipalResolution = {
  ...owner,
  principal: { kind: 'user', userId: 'u-stranger' },
}
const WORKSPACE = '00000000-0000-4000-8000-00000000000a'
const CHANNEL = '00000000-0000-4000-8000-00000000000b'

type Row = GuestShareRecord & {
  owner: string
  tokenDigest: string
  binding: string | null
  sealed: string | null
}

/** A store with the database's rules: owner-only, single browser binding, expiry, revoke. */
function memoryStore(clock: { now: Date }) {
  let next = 0
  const id = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  const rows: Row[] = []
  const feedback: (GuestFeedbackRecord & { state: string })[] = []
  const view = (row: Row): GuestShareRecord => ({ ...row, bound: row.binding !== null })
  const live = (row: Row) => !row.revokedAt && row.sealed && row.expiresAt > clock.now
  const store: GuestShareStore = {
    async create(principal, input) {
      const row: Row = {
        id: id(),
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        owner: principal.userId,
        tokenDigest: input.tokenDigest,
        binding: null,
        sealed: input.sealed,
        allowFeedback: input.allowFeedback,
        expiresAt: input.expiresAt,
        revokedAt: null,
        firstOpenedAt: null,
        lastOpenedAt: null,
        openCount: 0,
        bound: false,
        createdAt: clock.now,
      }
      rows.push(row)
      return view(row)
    },
    async list(principal, workspaceId, channelId) {
      return rows
        .filter((row) => row.owner === principal.userId && row.channelId === channelId)
        .filter((row) => row.workspaceId === workspaceId)
        .map(view)
    },
    async revoke(principal, workspaceId, shareId) {
      const row = rows.find((item) => item.id === shareId && item.owner === principal.userId)
      if (!row || row.workspaceId !== workspaceId) return undefined
      row.revokedAt ??= clock.now
      row.sealed = null
      return view(row)
    },
    async feedback(principal, _workspaceId, shareId) {
      const row = rows.find((item) => item.id === shareId && item.owner === principal.userId)
      if (!row) return undefined
      return feedback.filter((item) => item.shareId === shareId && item.state === 'pending')
    },
    async decide(principal, _workspaceId, feedbackId, decision) {
      const item = feedback.find((entry) => entry.id === feedbackId)
      const row = rows.find((entry) => entry.id === item?.shareId)
      if (!item || row?.owner !== principal.userId || item.state !== 'pending') return false
      item.state = decision
      return true
    },
    async open(input) {
      const row = rows.find((item) => item.id === input.shareId)
      if (!row || row.tokenDigest !== input.tokenDigest || !live(row)) return { status: 'missing' }
      if (input.recheck && row.binding === null) return { status: 'missing' }
      row.binding ??= input.bindingDigest
      if (row.binding !== input.bindingDigest) return { status: 'missing' }
      if (!input.recheck) row.openCount += 1
      return {
        status: 'open',
        sealed: row.sealed!,
        expiresAt: row.expiresAt,
        allowFeedback: row.allowFeedback,
      }
    },
    async submit(input) {
      const row = rows.find((item) => item.id === input.shareId)
      if (!row || row.tokenDigest !== input.tokenDigest || !live(row)) return 'missing'
      if (!row.allowFeedback || row.binding !== input.bindingDigest) return 'missing'
      feedback.push({
        id: id(),
        shareId: row.id,
        sealed: input.sealed,
        createdAt: clock.now,
        state: 'pending',
      })
      return 'queued'
    },
    async policy(principal) {
      if (principal.userId !== owner.principal.userId) throw new Error('Workspace unavailable')
      return policy
    },
    async setPolicy(principal, _workspaceId, enabled) {
      if (principal.userId !== owner.principal.userId) throw new Error('Workspace unavailable')
      policy = { enabled, events: [] }
      return policy
    },
  }
  let policy: GuestSharePolicyRecord = { enabled: true, events: [] }
  return { store, rows }
}

const json = (body: unknown, method = 'POST') =>
  new Request('https://adea.test/api', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body) }),
  })

async function share(store: GuestShareStore, clock: { now: Date }, allowFeedback = true) {
  const key = newGuestShareSecret()
  const token = newGuestShareSecret()
  const sealed = await sealGuestText(key, 'snapshot', '{"v":1}')
  const response = await guestShareCreateResponse(
    json({ sealed, lifetime: '1h', allowFeedback }),
    store,
    owner,
    WORKSPACE,
    CHANNEL,
    token,
    clock.now
  )
  expect(response.status).toBe(201)
  const body = (await response.json()) as { share: { id: string }; token: string }
  return { shareId: body.share.id, token: body.token, key }
}

const open = (store: GuestShareStore, body: Record<string, unknown>) =>
  guestShareOpenResponse(json(body), store)

const refusing = (limit: string): GuestShareStore =>
  ({
    async create() {
      throw Object.assign(new Error('limit'), { name: 'GuestShareLimitError', limit })
    },
  }) as unknown as GuestShareStore

const routeRequest = (method: string, headers: Record<string, string>) =>
  new Request('https://octy.test/api/v1/workspaces/w/channels/c/guest-shares', {
    method,
    headers,
  })

describe('guest share routes', () => {
  test('are off unless the deployment turns them on', () => {
    expect(guestSharesEnabled({})).toBe(false)
    expect(guestSharesEnabled({ ADEA_GUEST_SHARES: 'true' })).toBe(false)
    expect(guestSharesEnabled({ ADEA_GUEST_SHARES: 'enabled' })).toBe(true)
  })

  test('open in the first browser only, and answer every refusal the same way', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store } = memoryStore(clock)
    const link = await share(store, clock)
    const first = newGuestShareSecret()
    const opened = await open(store, {
      shareId: link.shareId,
      token: link.token,
      binding: first,
    })
    expect(opened.status).toBe(200)
    expect(opened.headers.get('cache-control')).toBe('private, no-store')
    expect(opened.headers.get('referrer-policy')).toBe('no-referrer')
    const body = (await opened.json()) as { sealed: string }
    expect(await openGuestText(link.key, 'snapshot', body.sealed)).toBe('{"v":1}')
    // The relay never sees the key.
    expect(JSON.stringify(body)).not.toContain(link.key)

    const refusals = [
      // Another browser with the right link.
      { shareId: link.shareId, token: link.token, binding: newGuestShareSecret() },
      // A forged token.
      { shareId: link.shareId, token: newGuestShareSecret(), binding: first },
      // Extra fields, a malformed id, and the key sent where it never belongs.
      { shareId: link.shareId, token: link.token, binding: first, key: link.key },
      { shareId: 'nope', token: link.token, binding: first },
    ]
    const answers = await Promise.all(refusals.map((refusal) => open(store, refusal)))
    for (const answer of answers) {
      expect(answer.status).toBe(404)
      expect(await answer.json()).toEqual({ code: 'not_found', message: 'Not found' })
    }
    // The bound browser still opens it on a reload.
    expect(
      (await open(store, { shareId: link.shareId, token: link.token, binding: first })).status
    ).toBe(200)
  })

  test('stop at expiry and on revoke, and revoke is the owner’s alone', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store } = memoryStore(clock)
    const expiring = await share(store, clock)
    const binding = newGuestShareSecret()
    const credentials = { shareId: expiring.shareId, token: expiring.token, binding }
    expect((await open(store, credentials)).status).toBe(200)
    clock.now = new Date('2026-12-15T11:00:01Z')
    expect((await open(store, credentials)).status).toBe(404)

    const revoked = await share(store, clock)
    const again = { shareId: revoked.shareId, token: revoked.token, binding }
    expect((await open(store, again)).status).toBe(200)
    const denied = await guestShareRevokeResponse(
      new Request('https://adea.test/api', { method: 'DELETE' }),
      store,
      stranger,
      WORKSPACE,
      revoked.shareId
    )
    expect(denied.status).toBe(404)
    expect((await open(store, again)).status).toBe(200)
    const done = await guestShareRevokeResponse(
      new Request('https://adea.test/api', { method: 'DELETE' }),
      store,
      owner,
      WORKSPACE,
      revoked.shareId
    )
    expect(done.status).toBe(200)
    expect((await open(store, again)).status).toBe(404)
  })

  test('create refuses anything but a sealed snapshot and a known lifetime', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store } = memoryStore(clock)
    const create = (body: unknown) =>
      guestShareCreateResponse(json(body), store, owner, WORKSPACE, CHANNEL, 'x', clock.now)
    expect((await create({ sealed: 'plain text!', lifetime: '1h' })).status).toBe(400)
    expect((await create({ sealed: 'abc', lifetime: '30d' })).status).toBe(400)
    expect((await create({ sealed: 'abc', lifetime: '1h', channelId: CHANNEL })).status).toBe(400)
    const list = await guestShareListResponse(
      new Request('https://adea.test/api'),
      store,
      owner,
      WORKSPACE,
      CHANNEL
    )
    expect(await list.json()).toEqual({ shares: [] })
  })

  test('a suggestion waits for the owner, sealed, until they use or dismiss it', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store } = memoryStore(clock)
    const link = await share(store, clock)
    const binding = newGuestShareSecret()
    await open(store, { shareId: link.shareId, token: link.token, binding })
    const sealed = await sealGuestText(link.key, 'feedback', 'Try the smaller fix first.')
    const fromElsewhere = await guestShareFeedbackResponse(
      json({ shareId: link.shareId, token: link.token, binding: newGuestShareSecret(), sealed }),
      store
    )
    expect(fromElsewhere.status).toBe(404)
    const sent = await guestShareFeedbackResponse(
      json({ shareId: link.shareId, token: link.token, binding, sealed }),
      store
    )
    expect(sent.status).toBe(202)
    const listed = (await (
      await guestShareFeedbackListResponse(
        new Request('https://adea.test/api'),
        store,
        owner,
        WORKSPACE,
        link.shareId
      )
    ).json()) as { feedback: { id: string; sealed: string }[] }
    expect(listed.feedback).toHaveLength(1)
    expect(await openGuestText(link.key, 'feedback', listed.feedback[0]!.sealed)).toBe(
      'Try the smaller fix first.'
    )
    // A snapshot key cannot pass a suggestion off as the snapshot.
    await expect(openGuestText(link.key, 'snapshot', listed.feedback[0]!.sealed)).rejects.toThrow()
    const decide = (who: WorkspacePrincipalResolution) =>
      guestFeedbackDecisionResponse(
        json({ decision: 'dismissed' }),
        store,
        who,
        WORKSPACE,
        listed.feedback[0]!.id
      )
    expect((await decide(stranger)).status).toBe(404)
    expect((await decide(owner)).status).toBe(200)
    expect((await decide(owner)).status).toBe(404)
  })

  test('the stored digest is the token’s SHA-256, never the token', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store, rows } = memoryStore(clock)
    const link = await share(store, clock)
    expect(rows[0]!.tokenDigest).toBe(await guestSha256Hex(link.token))
    expect(JSON.stringify(rows)).not.toContain(link.token)
  })

  test('a recheck is passed on as one, never binds, and must be a boolean', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store, rows } = memoryStore(clock)
    const link = await share(store, clock)
    const binding = newGuestShareSecret()
    const credentials = { shareId: link.shareId, token: link.token, binding }
    expect((await open(store, { ...credentials, recheck: true })).status).toBe(404)
    expect(rows[0]!.binding).toBeNull()
    expect((await open(store, credentials)).status).toBe(200)
    expect((await open(store, { ...credentials, recheck: true })).status).toBe(200)
    expect(rows[0]!.openCount).toBe(1)
    expect((await open(store, { ...credentials, recheck: 'yes' })).status).toBe(404)
  })

  test('a temporary session cannot make a link', async () => {
    const clock = { now: new Date('2026-12-15T10:00:00Z') }
    const { store, rows } = memoryStore(clock)
    const sealed = await sealGuestText(newGuestShareSecret(), 'snapshot', '{"v":1}')
    const refused = await guestShareCreateResponse(
      json({ sealed, lifetime: '1h' }),
      store,
      { ...owner, temporary: true },
      WORKSPACE,
      CHANNEL,
      newGuestShareSecret(),
      clock.now
    )
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'guest_share_account_required' })
    expect(rows).toHaveLength(0)
  })

  test('the live caps answer 409, each with its own code; the day’s counts answer 429', async () => {
    const sealed = await sealGuestText(newGuestShareSecret(), 'snapshot', '{"v":1}')
    const create = (limit: string) =>
      guestShareCreateResponse(
        json({ sealed, lifetime: '1h' }),
        refusing(limit),
        owner,
        WORKSPACE,
        CHANNEL,
        newGuestShareSecret()
      )
    const here = await create('shares')
    expect(here.status).toBe(409)
    expect(await here.json()).toMatchObject({ code: 'guest_share_limit' })
    const live = await create('owner_live')
    expect(live.status).toBe(409)
    expect(await live.json()).toMatchObject({ code: 'guest_share_live_limit' })
    for (const limit of ['owner', 'workspace']) {
      const recent = await create(limit)
      expect(recent.status).toBe(429)
      expect(await recent.json()).toMatchObject({ code: 'guest_share_rate_limit' })
    }
  })

  test('the owner’s writes come from this origin or a trusted desktop, as JSON', () => {
    const trusted = ['http://127.0.0.1:4789']
    const asJson = { 'content-type': 'application/json' }
    expect(
      guestShareWriteRefusal(routeRequest('GET', { origin: 'https://evil.test' }), trusted)
    ).toBe(null)
    expect(
      guestShareWriteRefusal(
        routeRequest('POST', { ...asJson, origin: 'https://octy.test' }),
        trusted
      )
    ).toBe(null)
    // A non-browser client sends neither header.
    expect(guestShareWriteRefusal(routeRequest('POST', asJson), trusted)).toBe(null)
    expect(
      guestShareWriteRefusal(
        routeRequest('POST', {
          ...asJson,
          origin: 'http://127.0.0.1:4789',
          'x-adea-client': 'desktop',
        }),
        trusted
      )
    ).toBe(null)
    expect(
      guestShareWriteRefusal(
        routeRequest('POST', { ...asJson, origin: 'https://evil.test' }),
        trusted
      )?.status
    ).toBe(403)
    expect(
      guestShareWriteRefusal(routeRequest('DELETE', { 'sec-fetch-site': 'cross-site' }), trusted)
        ?.status
    ).toBe(403)
    expect(
      guestShareWriteRefusal(
        routeRequest('POST', { 'content-type': 'text/plain', origin: 'https://octy.test' }),
        trusted
      )?.status
    ).toBe(415)
    expect(guestShareWriteRefusal(routeRequest('DELETE', {}), trusted)).toBe(null)
  })

  test('the guest budget counts an IPv4 address whole and an IPv6 address by its /64', () => {
    expect(guestAddressBucket('203.0.113.7')).toBe('203.0.113.7')
    expect(guestAddressBucket('203.0.113.8')).toBe('203.0.113.8')
    const prefix = '2001:db8:1:2::/64'
    for (const address of [
      '2001:db8:1:2::1',
      '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff',
      '2001:db8:1:2:3:4:5:6',
      '2001:db8:1:2::1%eth0',
    ])
      expect(guestAddressBucket(address)).toBe(prefix)
    expect(guestAddressBucket('2001:db8:1:3::1')).not.toBe(prefix)
    expect(guestAddressBucket('2001:db8::')).toBe('2001:db8:0:0::/64')
    expect(guestAddressBucket('::ffff:198.51.100.9')).toBe('198.51.100.9')
    // Unreadable input is its own bucket, never a shared one.
    expect(guestAddressBucket('1::2::3')).toBe('1::2::3')
    expect(guestAddressBucket('unknown')).toBe('unknown')
  })

  test('a create in a workspace with links off answers its own refusal', async () => {
    const response = await guestShareCreateResponse(
      json({
        sealed: await sealGuestText(newGuestShareSecret(), 'snapshot', '{}'),
        lifetime: '1h',
      }),
      {
        async create() {
          throw Object.assign(new Error('off'), { name: 'GuestSharesDisabledError' })
        },
      } as unknown as GuestShareStore,
      owner,
      WORKSPACE,
      CHANNEL,
      newGuestShareSecret()
    )
    expect(response.status).toBe(403)
    expect(((await response.json()) as { code: string }).code).toBe('guest_shares_disabled')
  })

  test('a create names the guest origin only when the deployment has one', async () => {
    const clock = { now: new Date('2026-12-18T10:00:00Z') }
    const { store } = memoryStore(clock)
    const create = (linkOrigin?: string) =>
      guestShareCreateResponse(
        json({ sealed: 'c2VhbGVk', lifetime: '1h' }),
        store,
        owner,
        WORKSPACE,
        CHANNEL,
        newGuestShareSecret(),
        clock.now,
        linkOrigin
      ).then((response) => response.json() as Promise<{ linkOrigin?: string }>)
    expect((await create()).linkOrigin).toBeUndefined()
    expect((await create('https://guest.octy.test')).linkOrigin).toBe('https://guest.octy.test')
  })

  test('the guest origin is a bare https origin, or nothing', () => {
    expect(guestLinkOrigin({})).toBeUndefined()
    expect(guestLinkOrigin({ ADEA_GUEST_ORIGIN: 'https://guest.octy.test' })).toBe(
      'https://guest.octy.test'
    )
    expect(guestLinkOrigin({ ADEA_GUEST_ORIGIN: 'https://guest.octy.test/' })).toBe(
      'https://guest.octy.test'
    )
    for (const value of [
      'http://guest.octy.test',
      'https://guest.octy.test/guest',
      'https://user:pass@guest.octy.test',
      'guest.octy.test',
      'https://guest.octy.test?x=1',
    ])
      expect(guestLinkOrigin({ ADEA_GUEST_ORIGIN: value })).toBeUndefined()
  })

  test('only owners and admins read or switch the policy; anyone else gets a 404', async () => {
    const { store } = memoryStore({ now: new Date() })
    const read = await guestSharePolicyResponse(json({}, 'GET'), store, owner, WORKSPACE)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({ policy: { enabled: true, events: [] } })
    expect(
      (await guestSharePolicyResponse(json({}, 'GET'), store, stranger, WORKSPACE)).status
    ).toBe(404)
    expect(
      (await guestSharePolicyUpdateResponse(json({ enabled: false }), store, stranger, WORKSPACE))
        .status
    ).toBe(404)
    for (const body of [{}, { enabled: 'no' }, { enabled: false, extra: 1 }])
      expect(
        (await guestSharePolicyUpdateResponse(json(body), store, owner, WORKSPACE)).status
      ).toBe(400)
    expect((await guestSharePolicyResponse(json({}, 'GET'), store, owner, 'nope')).status).toBe(404)
    const off = await guestSharePolicyUpdateResponse(
      json({ enabled: false }),
      store,
      owner,
      WORKSPACE
    )
    expect(off.status).toBe(200)
    expect(((await off.json()) as { policy: { enabled: boolean } }).policy.enabled).toBe(false)
  })

  test('the trail answers ids, names and times only', async () => {
    const at = new Date('2026-12-18T10:00:00Z')
    const store = {
      async policy() {
        return {
          enabled: false,
          events: [
            {
              id: 'e1',
              kind: 'disabled',
              shareId: null,
              ownerName: null,
              actorName: 'Ana',
              createdAt: at,
            },
          ],
        }
      },
    } as unknown as GuestShareStore
    const response = await guestSharePolicyResponse(json({}, 'GET'), store, owner, WORKSPACE)
    expect(await response.json()).toEqual({
      policy: {
        enabled: false,
        events: [
          {
            id: 'e1',
            kind: 'disabled',
            shareId: null,
            ownerName: null,
            actorName: 'Ana',
            at: at.toISOString(),
          },
        ],
      },
    })
  })
})
