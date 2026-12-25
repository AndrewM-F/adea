import type { PushPreferences } from '@adea-ai/types/push'

import { openDatabase } from '../offline/database'

/**
 * What this browser remembers of its own registration for notifications: the device id the server
 * gave it, and the notices it already showed. Ids only, shared by the page and the service worker.
 */
const STORE = 'state'
const DEVICE = 'device'
const SHOWN = 'shown'
const SHOWN_LIMIT = 100

export type PushDeviceRecord = Readonly<{
  /** The account that turned notifications on. */
  owner: string
  deviceId: string
  /** The sign-in it was registered under: a new one has to register again. */
  sessionId?: string
  /** The address registered last, so a renewal that changes nothing asks the server nothing. */
  address: string
  registeredAt: number
  /** The time zone its quiet hours were registered in. */
  timeZone?: string
  /** What it asked to hear about: the server forgets that with the sign-in it belonged to. */
  preferences?: PushPreferences
}>

const database = () => openDatabase('octy-push', [STORE])

export const readPushDeviceRecord = () => database().get<PushDeviceRecord>(STORE, DEVICE)
export const writePushDeviceRecord = (record: PushDeviceRecord) =>
  database().put(STORE, DEVICE, record)
export const forgetPushDeviceRecord = () => database().destroy()

export const readShownNotices = async () =>
  (await database().get<readonly string[]>(STORE, SHOWN)) ?? []
export const writeShownNotices = (ids: readonly string[]) =>
  database().put(STORE, SHOWN, ids.slice(-SHOWN_LIMIT))
