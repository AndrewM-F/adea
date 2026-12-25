/**
 * Checks for the push routes (`/api/v1/account/push/*`). Pure: no store, no request.
 */
import type { PushAddress } from '@adea-ai/db'
import { isKnownTimeZone } from '@adea-ai/types/notification-preferences'
import {
  isPushAppChannel,
  isPushNoticeKind,
  normalizePushPreferences,
  type PushNoticeKind,
  type PushNoticeLink,
  type PushPreferences,
  type PushPreferencesChange,
} from '@adea-ai/types/push'

import { isWebPushEndpoint } from './send'

export const PUSH_BODY_LIMIT = 8 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const isPushId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value)

/** APNs tokens are hex; FCM tokens are URL-safe with colons. */
const IOS_TOKEN = /^[0-9a-fA-F]{64,200}$/
const ANDROID_TOKEN = /^[A-Za-z0-9_:.-]{32,1024}$/

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function address(body: Record<string, unknown>): PushAddress | undefined {
  const { platform, address: value, channel } = body
  if (typeof value !== 'string' || value.length > 2048) return undefined
  if (platform === 'web')
    return isWebPushEndpoint(value) ? { platform, address: value, channel: null } : undefined
  if (platform === 'ios')
    return IOS_TOKEN.test(value) && isPushAppChannel(channel)
      ? { platform, address: value.toLowerCase(), channel }
      : undefined
  if (platform === 'android')
    return ANDROID_TOKEN.test(value) ? { platform, address: value, channel: null } : undefined
  return undefined
}

export type PushDeviceInput = PushAddress &
  Readonly<{
    deviceId?: string
    preferences?: PushPreferences
    change?: PushPreferencesChange
    timeZone: string
  }>

/** What a device sends to register, renew or change its choices; undefined when it is not that. */
export function pushDeviceInput(value: unknown): PushDeviceInput | undefined {
  if (!record(value)) return undefined
  const target = address(value)
  if (!target) return undefined
  if (value.deviceId !== undefined && !isPushId(value.deviceId)) return undefined
  if (value.preferences !== undefined && !record(value.preferences)) return undefined
  if (value.change !== undefined && !record(value.change)) return undefined
  return {
    ...target,
    ...(isPushId(value.deviceId) ? { deviceId: value.deviceId } : {}),
    ...(value.preferences === undefined
      ? {}
      : { preferences: normalizePushPreferences(value.preferences) }),
    // Its values are checked where it is applied, against the stored choices.
    ...(value.change === undefined ? {} : { change: value.change as PushPreferencesChange }),
    timeZone:
      typeof value.timeZone === 'string' && isKnownTimeZone(value.timeZone) ? value.timeZone : '',
  }
}

export type PushActivityInput = Readonly<{
  kind: PushNoticeKind
  eventKey: string
  link: PushNoticeLink
}>

const EVENT_KEY = /^[A-Za-z0-9_-]{16,128}$/

/**
 * What the desktop app reports of work on its own machine: a kind, an opaque name for the fact and
 * the workspace's ids. Any other field, a title or a path among them, refuses the whole report.
 */
export function pushActivityInput(value: unknown): PushActivityInput | undefined {
  if (!record(value)) return undefined
  const { kind, eventKey, workspaceId, channelId, taskId, ...rest } = value
  if (Object.keys(rest).length) return undefined
  if (!isPushNoticeKind(kind) || kind === 'device_request') return undefined
  if (typeof eventKey !== 'string' || !EVENT_KEY.test(eventKey)) return undefined
  const ids = { workspaceId, channelId, taskId }
  if (Object.values(ids).some((id) => id !== undefined && !isPushId(id))) return undefined
  // A conversation or task is only ever one of a workspace, whose membership decides who sees it.
  if (!isPushId(workspaceId) && (channelId !== undefined || taskId !== undefined)) return undefined
  return {
    kind,
    eventKey: `desktop:${eventKey}`,
    link: {
      ...(isPushId(workspaceId) ? { workspaceId } : {}),
      ...(isPushId(channelId) ? { channelId } : {}),
      ...(isPushId(taskId) ? { taskId } : {}),
    },
  }
}
