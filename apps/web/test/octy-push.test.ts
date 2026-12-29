// Notifications outside Octy (adea#431): what may be registered, what each push service is sent,
// where a notification leads, and what the background worker shows.
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import { PUSH_NOTICE_BODIES } from '@adea-ai/types/push'

import { shellIdentity } from '../../mobile/src/channels'
import { pushNoticeDestination } from '../src/lib/push/notice-destination'
import { glanceSupported } from '../src/lib/native/glance'
import { pushSupport, staleNoticeCopy } from '../src/lib/push/client'
import { pushActivityInput, pushDeviceInput } from '../src/server/push/input'
import {
  isWebPushEndpoint,
  pushKeys,
  pushPlatformsOf,
  resetPushTokensForTests,
  sendGlance,
  sendPush,
} from '../src/server/push/send'
import { noticesToShow, pendingAnswer } from '../src/service-worker/notices'

const noticeId = '3f1c5a52-0a7e-4d8e-9d43-2f2f0a5f1b10'
const workspaceId = '11111111-1111-4111-8111-111111111111'
const taskId = '22222222-2222-4222-8222-222222222222'
const web = 'https://fcm.googleapis.com/fcm/send/abc'

beforeEach(() => resetPushTokensForTests())

const later = (ms: number) => setSystemTime(Date.now() + ms)

describe('registering a device', () => {
  test('accepts only the browsers own push services', () => {
    expect(isWebPushEndpoint(web)).toBe(true)
    expect(isWebPushEndpoint('https://web.push.apple.com/x')).toBe(true)
    for (const refused of [
      'http://fcm.googleapis.com/x',
      'https://fcm.googleapis.com.evil.test/x',
      'https://evil.test/fcm.googleapis.com',
      'https://fcm.googleapis.com:8443/x',
      'https://user@fcm.googleapis.com/x',
      'https://169.254.169.254/latest',
      'not a url',
    ])
      expect(isWebPushEndpoint(refused)).toBe(false)
  })

  test('checks each platform address', () => {
    expect(pushDeviceInput({ platform: 'web', address: web, timeZone: 'Europe/Berlin' })).toEqual({
      platform: 'web',
      address: web,
      channel: null,
      timeZone: 'Europe/Berlin',
    })
    expect(pushDeviceInput({ platform: 'ios', address: 'AB'.repeat(32) })).toBeUndefined()
    expect(
      pushDeviceInput({ platform: 'ios', address: 'AB'.repeat(32), channel: 'dev' })
    ).toMatchObject({ address: 'ab'.repeat(32), channel: 'dev', timeZone: '' })
    expect(pushDeviceInput({ platform: 'desktop', address: web })).toBeUndefined()
    expect(pushDeviceInput({ platform: 'web', address: web, deviceId: 'nope' })).toBeUndefined()
  })

  test('a change names only the choices it is about', () => {
    const change = { replies: false, quietHours: { from: '21:00' } }
    expect(pushDeviceInput({ platform: 'web', address: web, change })).toMatchObject({ change })
    expect(pushDeviceInput({ platform: 'web', address: web, change: 'all' })).toBeUndefined()
  })

  test('a desktop report carries a kind and a hash, and any other field refuses it', () => {
    const eventKey = 'a'.repeat(43)
    expect(pushActivityInput({ kind: 'completed', eventKey })).toEqual({
      kind: 'completed',
      eventKey: `desktop:${eventKey}`,
      link: {},
    })
    expect(pushActivityInput({ kind: 'completed', eventKey, title: 'Secret' })).toBeUndefined()
    expect(pushActivityInput({ kind: 'device_request', eventKey })).toBeUndefined()
    expect(pushActivityInput({ kind: 'completed', eventKey, taskId })).toBeUndefined()
    expect(pushActivityInput({ kind: 'completed', eventKey: 'short' })).toBeUndefined()
  })
})

describe('sending', () => {
  const push = { deviceId: noticeId, noticeId, kind: 'awaiting_approval' as const }
  type Sent = { url: string; init: RequestInit }
  const transport = (answer: (url: string) => Response) => {
    const sent: Sent[] = []
    return {
      sent,
      fetch: async (url: string, init: RequestInit) => (sent.push({ url, init }), answer(url)),
    }
  }
  const header = (sent: Sent, name: string) => new Headers(sent.init.headers).get(name)

  test('an unconfigured service is off, and a malformed key does not switch one on', () => {
    expect(pushPlatformsOf(pushKeys({}))).toEqual([])
    expect(
      pushPlatformsOf(pushKeys({ PUSH_VAPID_KEY: '{"kty":"EC"}', PUSH_FCM_ACCOUNT: 'nope' }))
    ).toEqual([])
  })

  test('a browser gets an empty push signed for its own service', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true })
    const keys = pushKeys({ PUSH_VAPID_KEY: JSON.stringify(await exportJWK(pair.privateKey)) })
    const net = transport(() => new Response(null, { status: 201 }))
    const target = { ...push, platform: 'web' as const, address: web, channel: null }
    expect(await sendPush(keys, target, net)).toBe('sent')
    expect(await sendPush(keys, target, net)).toBe('sent')
    expect(net.sent[0]!.url).toBe(web)
    expect(net.sent[0]!.init.body ?? null).toBeNull()
    const [, token, key] = /^vapid t=([^,]+), ?k=(.+)$/.exec(
      header(net.sent[0]!, 'authorization')!
    )!
    expect(key).toBe(keys.web!.publicKey)
    const { payload } = await jwtVerify(token!, pair.publicKey)
    expect(payload.aud).toBe('https://fcm.googleapis.com')
    expect(payload.sub).toBe('https://octy.ink')
    // One signature serves the next pushes too.
    expect(header(net.sent[1]!, 'authorization')).toBe(header(net.sent[0]!, 'authorization'))
  })

  test('a phone gets a fixed sentence and the notice id, nothing else', async () => {
    const apns = await exportPKCS8(
      (await generateKeyPair('ES256', { extractable: true })).privateKey
    )
    const fcm = await exportPKCS8(
      (await generateKeyPair('RS256', { extractable: true })).privateKey
    )
    const keys = pushKeys({
      PUSH_APNS_KEY: apns,
      PUSH_APNS_KEY_ID: 'KEYID',
      PUSH_APNS_TEAM_ID: 'TEAM',
      PUSH_FCM_ACCOUNT: JSON.stringify({
        project_id: 'octy',
        client_email: 'push@octy.test',
        private_key: fcm,
      }),
    })
    const net = transport((url) =>
      url.includes('oauth2') ? Response.json({ access_token: 'token' }) : new Response('{}')
    )
    const ios = {
      ...push,
      platform: 'ios' as const,
      address: 'ab'.repeat(32),
      channel: 'preview' as const,
    }
    const android = {
      ...push,
      platform: 'android' as const,
      address: 'token:1',
      channel: null,
    }
    expect(await sendPush(keys, ios, net)).toBe('sent')
    expect(await sendPush(keys, android, net)).toBe('sent')
    const [apple, , google] = net.sent
    expect(apple!.url).toStartWith('https://api.push.apple.com/3/device/')
    expect(header(apple!, 'apns-topic')).toBe('dev.adea.octy.preview')
    for (const { init } of [apple!, google!]) {
      const body = String(init.body)
      expect(body).toContain(PUSH_NOTICE_BODIES.awaiting_approval)
      expect(body).toContain(noticeId)
      expect(body).not.toContain(workspaceId)
    }

    // Asking for the counts again carries no count, sentence or id, and shows nothing.
    net.sent.length = 0
    expect(await sendGlance(keys, ios, net)).toBe('sent')
    expect(await sendGlance(keys, android, net)).toBe('sent')
    expect(await sendGlance(keys, { platform: 'web', address: web, channel: null }, net)).toBe(
      'failed'
    )
    expect(net.sent).toHaveLength(2)
    expect(header(net.sent[0]!, 'apns-push-type')).toBe('background')
    expect(JSON.parse(String(net.sent[0]!.init.body))).toEqual({
      aps: { 'content-available': 1 },
      glance: '1',
    })
    expect(JSON.parse(String(net.sent[1]!.init.body)).message).toEqual({
      token: 'token:1',
      data: { glance: '1' },
      android: { priority: 'NORMAL', ttl: '86400s', collapse_key: 'octy-glance' },
    })
  })

  test('reaches each iPhone build under its own app id', async () => {
    const apns = await exportPKCS8(
      (await generateKeyPair('ES256', { extractable: true })).privateKey
    )
    const keys = pushKeys({
      PUSH_APNS_KEY: apns,
      PUSH_APNS_KEY_ID: 'KEYID',
      PUSH_APNS_TEAM_ID: 'TEAM',
    })
    for (const channel of ['dev', 'preview', 'production'] as const) {
      const net = transport(() => new Response('{}'))
      const target = { ...push, platform: 'ios' as const, address: 'ab'.repeat(32), channel }
      expect(await sendPush(keys, target, net)).toBe('sent')
      const { appId } = shellIdentity({ OCTY_CHANNEL: channel, OCTY_WEB_URL: 'https://octy.ink' })
      expect(header(net.sent[0]!, 'apns-topic')).toBe(appId)
      expect(net.sent[0]!.url.includes('sandbox')).toBe(channel === 'dev')
    }
  })

  test('tells a dead address from a passing failure', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true })
    const keys = pushKeys({ PUSH_VAPID_KEY: JSON.stringify(await exportJWK(pair.privateKey)) })
    const target = { ...push, platform: 'web' as const, address: web, channel: null }
    const outcome = (status: number) =>
      sendPush(
        keys,
        target,
        transport(() => new Response(null, { status }))
      )
    expect(await outcome(410)).toBe('gone')
    expect(await outcome(404)).toBe('gone')
    expect(await outcome(400)).toBe('failed')
  })

  test('a busy service is asked again, a few times and never before it said', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true })
    const keys = pushKeys({ PUSH_VAPID_KEY: JSON.stringify(await exportJWK(pair.privateKey)) })
    const target = { ...push, platform: 'web' as const, address: web, channel: null }
    const send = async (answers: readonly (readonly [number, string?])[]) => {
      const left = [...answers]
      const waits: number[] = []
      const net = transport(() => {
        const [status, after] = left.shift()!
        return new Response(null, { status, headers: after ? { 'retry-after': after } : {} })
      })
      const wait = async (ms: number) => void waits.push(ms)
      return [await sendPush(keys, target, { ...net, wait }), net.sent.length, waits]
    }
    expect(await send([[503], [201]])).toEqual(['sent', 2, [1000]])
    expect(await send([[429, '2'], [500], [201]])).toEqual(['sent', 3, [2000, 3000]])
    expect(await send([[503], [503], [503]])).toEqual(['busy', 3, [1000, 3000]])
    expect(await send([[429, '3600']])).toEqual(['busy', 1, []])
    expect(await send([[503], [410]])).toEqual(['gone', 2, [1000]])
  })

  test('a service that cannot be reached is asked again', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true })
    const keys = pushKeys({ PUSH_VAPID_KEY: JSON.stringify(await exportJWK(pair.privateKey)) })
    const target = { ...push, platform: 'web' as const, address: web, channel: null }
    const send = async (failures: number) => {
      let asked = 0
      const net = transport(() => {
        if (++asked <= failures) throw new TypeError('connection reset')
        return new Response(null, { status: 201 })
      })
      return [await sendPush(keys, target, { ...net, wait: async () => undefined }), asked]
    }
    expect(await send(1)).toEqual(['sent', 2])
    expect(await send(9)).toEqual(['busy', 3])
  })

  test('a slow busy service is given up on while the work after a response may still run', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true })
    const keys = pushKeys({ PUSH_VAPID_KEY: JSON.stringify(await exportJWK(pair.privateKey)) })
    const target = { ...push, platform: 'web' as const, address: web, channel: null }
    const started = Date.now()
    try {
      const net = transport(() => {
        later(9_900)
        return new Response(null, { status: 503 })
      })
      expect(await sendPush(keys, target, { ...net, wait: async (ms) => later(ms) })).toBe('busy')
      expect(Date.now() - started).toBeLessThan(30_000)
    } finally {
      setSystemTime()
    }
  })
})

test('a notification leads to the page that owns it', () => {
  const link = { workspaceId, channelId: taskId }
  expect(pushNoticeDestination('awaiting_approval', { workspaceId, taskId })).toBe(
    `/tasks/${workspaceId}/${taskId}`
  )
  expect(pushNoticeDestination('reply', link)).toBe(`/agents/${workspaceId}/${taskId}`)
  expect(pushNoticeDestination('device_request', link)).toBe('/machines')
  expect(pushNoticeDestination('completed', { runtimeSessionId: 'local' })).toBe('/machines')
  expect(pushNoticeDestination('summary', link)).toBe('/home')
})

test('an old decision says it may have changed', () => {
  expect(staleNoticeCopy({ state: 'open', kind: 'reply', href: '/' })).toBeUndefined()
  expect(staleNoticeCopy({ state: 'expired', kind: 'awaiting_approval', href: '/' })).toContain(
    'request'
  )
  expect(staleNoticeCopy({ state: 'unavailable', href: '/home' })).toBe(
    'That is no longer available'
  )
})

test('knows where notifications can work', () => {
  const browser = {
    userAgent: 'Mozilla/5.0 (Linux)',
    touchPoints: 0,
    standalone: false,
    canPush: true,
  }
  const iphone = { ...browser, userAgent: 'Mozilla/5.0 (iPhone)', touchPoints: 5 }
  expect(pushSupport(browser)).toBe('web')
  expect(pushSupport({ ...browser, canPush: false })).toBe('unsupported')
  expect(pushSupport(iphone)).toBe('install-first')
  expect(pushSupport({ ...iphone, standalone: true })).toBe('web')
  expect(pushSupport({ ...browser, userAgent: 'x OctyShell/1 (production; push)' })).toBe('native')
  expect(pushSupport({ ...browser, userAgent: 'x OctyShell/1 (production)' })).toBe('unsupported')
})

test('only an app that carries the home screen plugin is asked to draw', () => {
  expect(glanceSupported('x OctyShell/2 (production)')).toBe(true)
  expect(glanceSupported('x OctyShell/1 (production; push)')).toBe(false)
  expect(glanceSupported('Mozilla/5.0 (Linux; Android 16)')).toBe(false)
})

describe('what the background worker shows', () => {
  const now = Date.parse('2026-12-25T00:00:00Z')
  const notice = { id: noticeId, kind: 'reply', expiresAt: '2026-12-25T01:00:00Z' }
  const answer = pendingAnswer(200, { registered: true, notices: [notice, { id: 1 }] })

  test('shows each notice once, in fixed words', () => {
    expect(noticesToShow(answer, [], now)).toEqual([
      { id: noticeId, body: PUSH_NOTICE_BODIES.reply },
    ])
    expect(noticesToShow(answer, [noticeId], now)).toEqual([
      { id: null, body: 'Open Octy to see what is new.' },
    ])
    expect(noticesToShow(answer, [], now + 2 * 60 * 60_000)[0]!.id).toBeNull()
  })

  test('says nothing of the work when signed out or offline', () => {
    expect(pendingAnswer(401, null)).toEqual({ state: 'signed-out' })
    expect(noticesToShow({ state: 'signed-out' }, [], now)[0]!.body).toContain('Sign in')
    expect(pendingAnswer(503, null)).toEqual({ state: 'unknown' })
    expect(pendingAnswer(200, { registered: false, notices: [] })).toEqual({
      state: 'unregistered',
    })
  })
})
