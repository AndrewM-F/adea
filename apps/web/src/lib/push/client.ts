import {
  defaultPushPreferences,
  isPushDecision,
  type PushDeviceView,
  type PushNoticeKind,
  type PushPlatform,
  type PushPreferences,
  type PushPreferencesChange,
} from '@adea-ai/types/push'

import { handOverProgress, progressHere, setGlanceProgress } from '../native/glance'
import * as native from '../native/push'
import { nativeShell } from '../native/shell'
import type { SignedIn } from '../offline/session'
import { remoteClient } from '../remote-client'
import {
  forgetPushDeviceRecord,
  readPushDeviceRecord,
  writePushDeviceRecord,
  type PushDeviceRecord,
} from './device-record'

/**
 * This phone or browser's side of notifications (adea#431): whether it can have them, turning them
 * on from a tap, keeping its address current, and turning them off. The server decides what is sent;
 * nothing private is ever part of it.
 */

/** How this page could be reached while it is closed. */
export type PushSupport =
  | 'native'
  | 'web'
  /** Safari on an iPhone or iPad allows notifications only to an app on the home screen. */
  | 'install-first'
  | 'unsupported'

export function pushSupport(
  browser: Readonly<{
    userAgent: string
    touchPoints: number
    standalone: boolean
    canPush: boolean
  }>
): PushSupport {
  const shell = nativeShell(browser.userAgent)
  if (shell) return shell.supported && shell.push ? 'native' : 'unsupported'
  const ios =
    /iPhone|iPad|iPod/.test(browser.userAgent) ||
    (/Macintosh/.test(browser.userAgent) && browser.touchPoints > 1)
  if (ios && !browser.standalone) return 'install-first'
  return browser.canPush ? 'web' : 'unsupported'
}

const currentSupport = () =>
  pushSupport({
    userAgent: navigator.userAgent,
    touchPoints: navigator.maxTouchPoints,
    standalone:
      window.matchMedia('(display-mode: standalone)').matches ||
      ('standalone' in navigator && navigator.standalone === true),
    canPush: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  })

/** An address is sent again this often even when it did not change, so the device stays known. */
const RENEW_MS = 7 * 24 * 60 * 60_000

type Status = Readonly<{
  platforms: readonly PushPlatform[]
  publicKey: string | null
  device: PushDeviceView | null
}>

type Address = Readonly<{
  platform: PushPlatform
  address: string
  channel?: string
}>

const path = (rest = '') => `/v1/account/push${rest}`

const readStatus = (deviceId?: string) =>
  remoteClient().relayJson<Status>(
    path(deviceId ? `?device=${encodeURIComponent(deviceId)}` : ''),
    { method: 'GET', priority: 'high' }
  )

const timeZoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const signedInOf = (record: PushDeviceRecord): SignedIn => ({
  owner: record.owner,
  sessionId: record.sessionId ?? '',
})

/** How often notifications were turned off in this page: an answer from before is not remembered. */
let forgotten = 0

async function sendRegistration(
  { owner, sessionId }: SignedIn,
  address: Address,
  extra: Readonly<{
    deviceId?: string
    preferences?: PushPreferences
    change?: PushPreferencesChange
  }>
): Promise<PushDeviceView> {
  const timeZone = timeZoneHere()
  const asked = forgotten
  const { device } = await remoteClient().relayJson<{ device: PushDeviceView }>(path('/devices'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...address,
      ...extra,
      timeZone,
    }),
  })
  const record: PushDeviceRecord = {
    owner,
    sessionId,
    deviceId: device.id,
    address: address.address,
    registeredAt: Date.now(),
    timeZone,
    preferences: device.preferences,
  }
  if (asked === forgotten) {
    await writePushDeviceRecord(record)
    await setGlanceProgress(device.preferences.progress)
  }
  return device
}

const nativeAddress = (device: native.PushDevice): Address => ({
  platform: device.platform,
  address: device.token,
  ...(device.platform === 'ios' ? { channel: device.channel } : {}),
})

const applicationKey = (publicKey: string) =>
  Uint8Array.from(atob(publicKey.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0)
  )

/** This browser's subscription for this server, replacing one made for another server key. */
async function subscribe(publicKey: string): Promise<Address> {
  const { pushManager } = await navigator.serviceWorker.ready
  const key = applicationKey(publicKey)
  const existing = await pushManager.getSubscription()
  const existingKey = existing?.options.applicationServerKey
  const same =
    existingKey && new Uint8Array(existingKey).every((byte, index) => byte === key[index])
  if (existing && !same) await existing.unsubscribe()
  const subscription =
    existing && same
      ? existing
      : await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  return { platform: 'web', address: subscription.endpoint }
}

export type PushState =
  /** Not possible here, or this server cannot send to this kind of device. */
  | Readonly<{ state: 'unavailable'; reason: 'install-first' | 'unsupported' }>
  /** The person refused, and only the system's or browser's own settings can change that. */
  | Readonly<{ state: 'blocked' }>
  | Readonly<{ state: 'off' }>
  | Readonly<{ state: 'on'; device: PushDeviceView }>

const permissionHere = async (support: PushSupport) =>
  support === 'native' ? native.permission() : Notification.permission

const platformHere = (support: PushSupport): PushPlatform =>
  support !== 'native' ? 'web' : /\bAndroid\b/.test(navigator.userAgent) ? 'android' : 'ios'

/** Where notifications stand on this device. It never asks for permission. */
export async function readPushState(): Promise<PushState> {
  const support = currentSupport()
  if (support === 'install-first' || support === 'unsupported')
    return { state: 'unavailable', reason: support }
  const record = await readPushDeviceRecord().catch(() => undefined)
  const status = await readStatus(record?.deviceId)
  if (!status.platforms.includes(platformHere(support)))
    return { state: 'unavailable', reason: 'unsupported' }
  const permission = await permissionHere(support)
  if (permission === 'denied') return { state: 'blocked' }
  // Without the permission nothing shows, whatever the server would still send.
  return status.device && permission === 'granted'
    ? { state: 'on', device: status.device }
    : { state: 'off' }
}

/** Names the device again, with its choices only for a server that forgot them. */
const sameDevice = ({ deviceId, preferences }: PushDeviceRecord) => ({
  deviceId,
  // An empty change leaves the ones the server has.
  ...(preferences ? { preferences, change: {} } : {}),
})

/**
 * This account's registration here from before the browser or phone took the permission back.
 * Turning notifications off in Octy forgets it.
 */
async function registeredBefore({ owner }: SignedIn) {
  const record = await readPushDeviceRecord().catch(() => undefined)
  return record?.owner === owner ? sameDevice(record) : {}
}

/** Registers a phone, with the work in progress it already shows by its own choice. */
async function registerPhone(signedIn: SignedIn, address: Address): Promise<PushDeviceView> {
  const before = await registeredBefore(signedIn)
  const shows = await progressHere()
  const device = await sendRegistration(
    signedIn,
    address,
    shows ? { preferences: defaultPushPreferences, ...before, change: { progress: true } } : before
  )
  if (shows) handOverProgress()
  return device
}

/** Turns notifications on. Call it from a tap: that is when browsers and phones may ask. */
export async function enablePush(signedIn: SignedIn): Promise<PushState> {
  const support = currentSupport()
  if (support === 'native') {
    const device = await native.register()
    if (device === 'denied') return { state: 'blocked' }
    if (device === 'unsupported') return { state: 'unavailable', reason: 'unsupported' }
    return {
      state: 'on',
      device: await registerPhone(signedIn, nativeAddress(device)),
    }
  }
  if (support !== 'web') return { state: 'unavailable', reason: support }
  // First, while the tap still counts: a request in between would lose it in Safari.
  const permission = await Notification.requestPermission()
  if (permission === 'denied') return { state: 'blocked' }
  if (permission !== 'granted') return { state: 'off' }
  const { publicKey } = await readStatus()
  if (!publicKey) return { state: 'unavailable', reason: 'unsupported' }
  return {
    state: 'on',
    device: await sendRegistration(
      signedIn,
      await subscribe(publicKey),
      await registeredBefore(signedIn)
    ),
  }
}

/**
 * Saves one change (without `change`, every choice) to what this device wants to hear about.
 * `preferences` is what the page shows with it, for a server that has none; the answer also has what another page changed.
 */
export async function savePushPreferences(
  preferences: PushPreferences,
  change?: PushPreferencesChange
): Promise<PushDeviceView> {
  const record = await readPushDeviceRecord()
  if (!record) throw new Error('This device is not registered')
  const support = currentSupport()
  const channel = nativeShell()?.channel
  const platform = platformHere(support)
  return sendRegistration(
    signedInOf(record),
    { platform, address: record.address, ...(platform === 'ios' ? { channel } : {}) },
    { deviceId: record.deviceId, preferences, ...(change ? { change } : {}) }
  )
}

/** Stops notifications here: the server forgets the address, and the browser or phone drops it. */
export async function forgetPushDevice(): Promise<void> {
  forgotten += 1
  const record = await readPushDeviceRecord().catch(() => undefined)
  // The address goes even when the server cannot be told; its next push then finds nobody.
  await Promise.allSettled([
    setGlanceProgress(false),
    record &&
      remoteClient().relayJson(path(`/devices/${encodeURIComponent(record.deviceId)}`), {
        method: 'DELETE',
        signal: AbortSignal.timeout(5_000),
      }),
    nativeShell()
      ? native.unregister()
      : navigator.serviceWorker
          ?.getRegistration()
          .then((registration) => registration?.pushManager?.getSubscription())
          .then((subscription) => subscription?.unsubscribe()),
  ])
  await forgetPushDeviceRecord()
}

/**
 * Keeps an already registered device reachable: sends its address again when the browser or phone
 * replaced it, its time zone changed, or now and then. It never asks for permission, and never turns on by itself: another
 * person signing in here starts without notifications.
 */
export async function renewPushDevice(signedIn: SignedIn): Promise<void> {
  const record = await readPushDeviceRecord()
  if (!record) return
  if (record.owner !== signedIn.owner) return forgetPushDevice()
  const support = currentSupport()
  if (support !== 'native' && support !== 'web') return
  let address: Address
  if (support === 'native') {
    if ((await native.permission()) !== 'granted') return
    const device = await native.register()
    if (typeof device === 'string') return
    address = nativeAddress(device)
  } else {
    if (Notification.permission !== 'granted') return
    const { pushManager } = await navigator.serviceWorker.ready
    const subscription = await pushManager.getSubscription()
    if (subscription) address = { platform: 'web', address: subscription.endpoint }
    else {
      const { publicKey } = await readStatus()
      if (!publicKey) return
      address = await subscribe(publicKey)
    }
  }
  if (
    address.address === record.address &&
    record.sessionId === signedIn.sessionId &&
    record.timeZone === timeZoneHere() &&
    Date.now() - record.registeredAt < RENEW_MS
  )
    return
  await sendRegistration(signedIn, address, sameDevice(record))
}

/** The phone gave this app another address while it was open. */
export async function adoptPushAddress(device: native.PushDevice): Promise<void> {
  const record = await readPushDeviceRecord()
  if (!record || record.address === device.token) return
  await sendRegistration(signedInOf(record), nativeAddress(device), { deviceId: record.deviceId })
}

export type OpenedNotice = Readonly<{
  state: 'open' | 'expired' | 'unavailable'
  kind?: PushNoticeKind
  href: string
}>

/** Where a tapped notification leads now. The server checks again that this person may go there. */
export async function openNotice(noticeId: string): Promise<OpenedNotice> {
  const opened = await remoteClient().relayJson<OpenedNotice>(
    path(`/notices/${encodeURIComponent(noticeId)}`),
    { method: 'GET', priority: 'high' }
  )
  void takeOffLockScreen(noticeId).catch(() => undefined)
  return opened
}

async function takeOffLockScreen(noticeId: string): Promise<void> {
  if (nativeShell()) return native.clear([noticeId])
  const registration = await navigator.serviceWorker?.getRegistration()
  for (const notification of (await registration?.getNotifications({ tag: noticeId })) ?? [])
    notification.close()
}

/** What an old notification says when it is opened: a decision may have been made since. */
export function staleNoticeCopy(opened: OpenedNotice): string | undefined {
  if (opened.state === 'unavailable') return 'That is no longer available'
  if (opened.state !== 'expired') return undefined
  return opened.kind && isPushDecision(opened.kind)
    ? 'That request is old. This is how it stands now.'
    : 'That was a while ago. This is how it stands now.'
}
