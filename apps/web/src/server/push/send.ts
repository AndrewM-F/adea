/**
 * Sends pushes to browsers (Web Push), iPhones (APNs) and Android phones (FCM), adea#431.
 *
 * What leaves Adea is never private: a browser gets an empty push and asks for its notices with its
 * own session; a phone gets a fixed sentence and a random notice id. Each service is used only when
 * its keys are configured. Signing is `jose`; nothing here encrypts, because there is nothing to hide.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly.
 */
import type { PushAddress, PushDelivery } from '@adea-ai/db'
import {
  isPushDecision,
  PUSH_NOTICE_BODIES,
  PUSH_NOTICE_LIFETIME_MS,
  type PushPlatform,
} from '@adea-ai/types/push'
import { importJWK, importPKCS8, SignJWT, type JWK } from 'jose'

type Environment = Readonly<Record<string, string | undefined>>

/** The iPhone app's id for each build (`apps/mobile/src/channels.ts`); APNs calls it the topic. */
const IOS_APP_IDS = {
  dev: 'dev.adea.octy.dev',
  preview: 'dev.adea.octy.preview',
  production: 'dev.adea.octy',
} as const
const APP_NAME = 'Octy'
const TTL_SECONDS = PUSH_NOTICE_LIFETIME_MS / 1000
/** One slow push service never holds the others, or the isolate, for longer. */
const SEND_TIMEOUT_MS = 10_000
/** How long to wait before asking a busy service again, each time; a longer wait is not made here. */
const BUSY_WAITS_MS = [1_000, 3_000] as const
const BUSY_WAIT_LIMIT_MS = 5_000
/** No request starts later than this: work after a response is stopped once it took 30 s. */
const LAST_SEND_MS = 15_000

export type PushKeys = Readonly<{
  web?: Readonly<{ key: JWK; publicKey: string; subject: string }>
  ios?: Readonly<{ key: string; keyId: string; teamId: string }>
  android?: Readonly<{ projectId: string; clientEmail: string; privateKey: string }>
}>

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function json(value: string | undefined): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value ?? '')
    return record(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/** The uncompressed P-256 point browsers take as `applicationServerKey`. */
function vapidPublicKey(jwk: Record<string, unknown>): string | undefined {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return undefined
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return undefined
  const [x, y] = [Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]
  if (x.length !== 32 || y.length !== 32) return undefined
  return base64Url(Buffer.concat([Buffer.from([4]), x, y]))
}

/** The services this deployment holds keys for. A malformed key leaves its service off. */
export function pushKeys(environment: Environment): PushKeys {
  const vapid = json(environment.PUSH_VAPID_KEY)
  const publicKey = vapid && vapidPublicKey(vapid)
  const account = json(environment.PUSH_FCM_ACCOUNT)
  const { PUSH_APNS_KEY: key, PUSH_APNS_KEY_ID: keyId, PUSH_APNS_TEAM_ID: teamId } = environment
  return {
    ...(vapid && publicKey
      ? {
          web: {
            key: vapid as JWK,
            publicKey,
            subject: environment.AUTH_BASE_URL?.startsWith('https://')
              ? environment.AUTH_BASE_URL
              : 'https://octy.ink',
          },
        }
      : {}),
    ...(key && keyId && teamId ? { ios: { key, keyId, teamId } } : {}),
    ...(typeof account?.project_id === 'string' &&
    typeof account.client_email === 'string' &&
    typeof account.private_key === 'string'
      ? {
          android: {
            projectId: account.project_id,
            clientEmail: account.client_email,
            privateKey: account.private_key,
          },
        }
      : {}),
  }
}

export const pushPlatformsOf = (keys: PushKeys): PushPlatform[] =>
  (['web', 'ios', 'android'] as const).filter((platform) => keys[platform] !== undefined)

/**
 * The browsers' own push services. An endpoint is an address a browser hands us and the Worker then
 * posts to, so any other host is refused: nobody can point Adea at a server of their choice.
 */
const WEB_PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
]

export function isWebPushEndpoint(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    WEB_PUSH_HOSTS.some((host) => host.test(url.hostname))
  )
}

/** Signed tokens are reused until shortly before they lapse: signing is most of a push's CPU. */
const tokens = new Map<string, { value: string; until: number }>()

async function reused(
  name: string,
  now: number,
  lifetimeMs: number,
  mint: () => Promise<string>
): Promise<string> {
  const kept = tokens.get(name)
  if (kept && kept.until > now) return kept.value
  const value = await mint()
  tokens.set(name, { value, until: now + lifetimeMs })
  return value
}

/** Tests only: forgets the tokens this isolate reuses. */
export function resetPushTokensForTests(): void {
  tokens.clear()
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>
type Send = Readonly<{ fetch: Fetch; now: number; wait: (ms: number) => Promise<unknown> }>

function webRequest(keys: NonNullable<PushKeys['web']>, push: PushDelivery, send: Send) {
  const audience = new URL(push.address).origin
  return reused(`web:${keys.publicKey}:${audience}`, send.now, 11 * 60 * 60_000, async () =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
      .setAudience(audience)
      .setSubject(keys.subject)
      .setExpirationTime(Math.floor(send.now / 1000) + 12 * 60 * 60)
      .sign(await importJWK(keys.key, 'ES256'))
  ).then((token) =>
    send.fetch(push.address, {
      method: 'POST',
      headers: {
        authorization: `vapid t=${token}, k=${keys.publicKey}`,
        ttl: String(TTL_SECONDS),
        urgency: isPushDecision(push.kind) ? 'high' : 'normal',
        // A push still waiting for the device is replaced, never delivered beside its own retry.
        topic: push.noticeId.replaceAll('-', ''),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  )
}

type ApplePush = Readonly<{ headers: Record<string, string>; body: Record<string, unknown> }>

function appleNotice(push: PushDelivery): ApplePush {
  const decision = isPushDecision(push.kind)
  return {
    headers: {
      'apns-push-type': 'alert',
      'apns-priority': decision ? '10' : '5',
      'apns-collapse-id': push.noticeId,
    },
    body: {
      aps: {
        alert: { title: APP_NAME, body: PUSH_NOTICE_BODIES[push.kind] },
        'interruption-level': decision ? 'time-sensitive' : 'active',
        ...(decision ? { sound: 'default' } : {}),
      },
      noticeId: push.noticeId,
    },
  }
}

/** Shows nothing: it wakes the app, which asks for the counts with its own sign-in. */
const APPLE_GLANCE: ApplePush = {
  headers: {
    'apns-push-type': 'background',
    'apns-priority': '5',
    'apns-collapse-id': 'octy-glance',
  },
  body: { aps: { 'content-available': 1 }, glance: '1' },
}

function iosRequest(
  keys: NonNullable<PushKeys['ios']>,
  { address, channel: build }: PushAddress,
  push: ApplePush,
  send: Send
) {
  // Apple refuses tokens older than an hour, and new ones more often than every 20 minutes.
  return reused(`ios:${keys.keyId}`, send.now, 45 * 60_000, async () =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keys.keyId })
      .setIssuer(keys.teamId)
      .setIssuedAt(Math.floor(send.now / 1000))
      .sign(await importPKCS8(keys.key, 'ES256'))
  ).then((token) => {
    const channel = build ?? 'production'
    // A development build is signed for Apple's test service.
    const origin =
      channel === 'dev' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'
    return send.fetch(`${origin}/3/device/${encodeURIComponent(address)}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${token}`,
        'apns-topic': IOS_APP_IDS[channel],
        'apns-expiration': String(Math.floor(send.now / 1000) + TTL_SECONDS),
        'content-type': 'application/json',
        ...push.headers,
      },
      body: JSON.stringify(push.body),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  })
}

const isBusy = ({ status }: Response) => status === 429 || status >= 500
const SERVICE_BUSY = new Error('PUSH_SERVICE_BUSY')

async function androidToken(keys: NonNullable<PushKeys['android']>, send: Send): Promise<string> {
  return reused(`android:${keys.clientEmail}`, send.now, 50 * 60_000, async () => {
    const issued = Math.floor(send.now / 1000)
    const assertion = await new SignJWT({
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(keys.clientEmail)
      .setAudience('https://oauth2.googleapis.com/token')
      .setIssuedAt(issued)
      .setExpirationTime(issued + 60 * 60)
      .sign(await importPKCS8(keys.privateKey, 'RS256'))
    const answer = await send.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    if (isBusy(answer)) throw SERVICE_BUSY
    const body: unknown = await answer.json()
    if (!answer.ok || !record(body) || typeof body.access_token !== 'string')
      throw new Error('PUSH_TOKEN_REFUSED')
    return body.access_token
  })
}

function googleNotice(push: PushDelivery): Record<string, unknown> {
  const decision = isPushDecision(push.kind)
  return {
    notification: { title: APP_NAME, body: PUSH_NOTICE_BODIES[push.kind] },
    data: { noticeId: push.noticeId },
    android: {
      priority: decision ? 'HIGH' : 'NORMAL',
      ttl: `${TTL_SECONDS}s`,
      collapse_key: push.noticeId,
      notification: {
        channel_id: decision ? 'octy-decisions' : 'octy-updates',
        tag: push.noticeId,
      },
    },
  }
}

const GOOGLE_GLANCE = {
  data: { glance: '1' },
  android: { priority: 'NORMAL', ttl: `${TTL_SECONDS}s`, collapse_key: 'octy-glance' },
}

async function androidRequest(
  keys: NonNullable<PushKeys['android']>,
  { address }: PushAddress,
  message: Record<string, unknown>,
  send: Send
) {
  const token = await androidToken(keys, send)
  return send.fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(keys.projectId)}/messages:send`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { token: address, ...message } }),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    }
  )
}

/**
 * - `sent`: the service accepted it.
 * - `gone`: the address will never work again (uninstalled, permission withdrawn, token rotated).
 * - `busy`: the service could not be reached or take it now, nor when it was asked again.
 * - `failed`: anything else; the notice stays readable when Octy is opened.
 */
export type PushOutcome = 'sent' | 'gone' | 'busy' | 'failed'

const GONE_REASONS = /BadDeviceToken|DeviceTokenNotForTopic|ExpiredToken|Unregistered|UNREGISTERED/

async function outcomeOf(push: PushAddress, answer: Response): Promise<PushOutcome> {
  if (answer.ok) return 'sent'
  if (isBusy(answer)) return 'busy'
  if (push.platform === 'web')
    return answer.status === 404 || answer.status === 410 ? 'gone' : 'failed'
  const body = await answer.text().catch(() => '')
  return answer.status === 410 || GONE_REASONS.test(body) ? 'gone' : 'failed'
}

/** What the service asked to be left alone for, if it said. */
function retryAfterMs(answer: Response, now: number): number | undefined {
  const value = answer.headers.get('retry-after')
  if (!value) return undefined
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined
}

/** The answer; a sign-in service that is busy counts as the push service being busy. */
const orBusy = (request: Promise<Response | undefined>) =>
  request.catch((error: unknown) => {
    if (error === SERVICE_BUSY) return new Response(null, { status: 503 })
    throw error
  })

/** Sends one push, a few times to a busy service. It never throws or reports the address. */
export async function sendPush(
  keys: PushKeys,
  push: PushDelivery,
  options: Partial<Send> = {}
): Promise<PushOutcome> {
  return attempt(push, options, async (send) => {
    if (push.platform === 'web') return keys.web && webRequest(keys.web, push, send)
    if (push.platform === 'ios')
      return keys.ios && iosRequest(keys.ios, push, appleNotice(push), send)
    return keys.android && androidRequest(keys.android, push, googleNotice(push), send)
  })
}

/** Tells a phone that its counts of work may have changed. It carries nothing and shows nothing. */
export async function sendGlance(
  keys: PushKeys,
  phone: PushAddress,
  options: Partial<Send> = {}
): Promise<PushOutcome> {
  return attempt(phone, options, async (send) => {
    if (phone.platform === 'ios') return keys.ios && iosRequest(keys.ios, phone, APPLE_GLANCE, send)
    return phone.platform === 'android' && keys.android
      ? androidRequest(keys.android, phone, GOOGLE_GLANCE, send)
      : undefined
  })
}

/** Asks a few times while the service is busy; no answer means it has no key here. */
async function attempt(
  address: PushAddress,
  options: Partial<Send>,
  request: (send: Send) => Promise<Response | undefined>
): Promise<PushOutcome> {
  const ask = options.fetch ?? ((input, init) => fetch(input, init))
  const send: Send = {
    // One that never answered is asked again like a busy one: the notice's id replaces its repeat.
    fetch: (input, init) => ask(input, init).catch(() => new Response(null, { status: 503 })),
    now: options.now ?? Date.now(),
    wait: options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  }
  if (address.platform === 'web' && !isWebPushEndpoint(address.address)) return 'gone'
  const started = Date.now()
  try {
    for (const pause of [...BUSY_WAITS_MS, undefined]) {
      const answer = await orBusy(request(send))
      if (!answer) return 'failed'
      const outcome = await outcomeOf(address, answer)
      if (outcome !== 'busy' || pause === undefined) return outcome
      const wait = Math.max(pause, retryAfterMs(answer, send.now) ?? 0)
      if (wait > BUSY_WAIT_LIMIT_MS || Date.now() - started + wait > LAST_SEND_MS) return 'busy'
      await send.wait(wait)
    }
    return 'busy'
  } catch {
    return 'failed'
  }
}
