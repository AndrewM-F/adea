/**
 * The notification routes (`/api/v1/account/push/*`, adea#431) on the Effect request boundary: a
 * device registers, reads what it was woken for, asks where a notification leads and stops. Every
 * answer is the signed-in account's own, checked again on each request, and never names an address.
 */
import {
  openPushNotice,
  pendingPushNotices,
  readPushDevice,
  registerPushDevice,
  removePushDevice,
  removeSessionPushDevices,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { pushNoticeDestination } from '../../lib/push/notice-destination'
import { accountSessionEnded } from '../auth-service'
import { readBoundedJsonEffect } from '../bounded-request-body'
import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, trustedDesktopWorkspaceRequest } from '../desktop-workspace'
import { isPushId, PUSH_BODY_LIMIT, pushActivityInput, pushDeviceInput } from '../push/input'
import { notifyOnceRecorded } from '../push/notify'
import { pushKeys, pushPlatformsOf } from '../push/send'
import { workspaceJsonResponse } from '../workspace-response'
import { accountPrincipal, guard, type AccountProgram } from './account'
import { readAuthConnectionString } from './auth-database'
import { settledStep } from './boundary'
import { RequestDatabase } from './database'
import {
  WorkspaceRouteForbidden,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './error-catalogue'
import { RuntimeConfig } from './runtime-config'

const PRIVATE = { headers: { 'cache-control': 'private, no-store' } }

/** GET /api/v1/account/push?device=: what this deployment can send to, and this device's choices. */
export function pushStatusProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const keys = pushKeys((yield* RuntimeConfig).environment)
      const deviceId = new URL(request.url).searchParams.get('device')
      const database = yield* RequestDatabase
      const device = isPushId(deviceId)
        ? yield* database.use((db) => readPushDevice(db, resolution.principal, deviceId))
        : null
      return workspaceJsonResponse(
        { platforms: pushPlatformsOf(keys), publicKey: keys.web?.publicKey ?? null, device },
        resolution,
        request,
        PRIVATE
      )
    })
  )
}

/** POST /api/v1/account/push/devices: registers this device, renews it or changes its choices. */
export function pushRegisterProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      // A registration ends with its sign-in. A desktop session names none, and the desktop app shows
      // its own notifications.
      const { sessionId } = resolution
      if (!sessionId) return yield* Effect.fail(new WorkspaceRouteForbidden())
      const read = yield* readBoundedJsonEffect(request, PUSH_BODY_LIMIT)
      const input = read.ok ? pushDeviceInput(read.value) : undefined
      if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const { environment } = yield* RuntimeConfig
      const keys = pushKeys(environment)
      if (!keys[input.platform]) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const database = yield* RequestDatabase
      const device = yield* database.use((db) =>
        registerPushDevice(db, resolution.principal, {
          ...input,
          sessionId,
        })
      )
      if (!device) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      // A sign-out drops the devices it finds: one that ran before this row was there missed it.
      // Only a clear answer that the sign-in is over drops this one.
      const ended = yield* settledStep(() =>
        accountSessionEnded(request, environment, readAuthConnectionString(environment))
      )
      if (ended) {
        yield* database.use((db) => removeSessionPushDevices(db, sessionId))
        return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      }
      return workspaceJsonResponse({ device }, resolution, request, PRIVATE)
    })
  )
}

/** DELETE /api/v1/account/push/devices/:deviceId: sends nothing more to it. Safe to repeat. */
export function pushRemoveProgram(request: Request, deviceId: string): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      if (!isPushId(deviceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const database = yield* RequestDatabase
      yield* database.use((db) => removePushDevice(db, resolution.principal, deviceId))
      return workspaceJsonResponse({ removed: true }, resolution, request, PRIVATE)
    })
  )
}

/** GET /api/v1/account/push/devices/:deviceId/notices: what an empty push was about. */
export function pushPendingProgram(request: Request, deviceId: string): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      if (!isPushId(deviceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const database = yield* RequestDatabase
      const notices = yield* database.use((db) =>
        pendingPushNotices(db, resolution.principal, deviceId)
      )
      // A device this account does not have: its worker stops listening.
      return workspaceJsonResponse(
        { registered: notices !== null, notices: notices ?? [] },
        resolution,
        request,
        PRIVATE
      )
    })
  )
}

/**
 * GET /api/v1/account/push/notices/:noticeId: where a notification leads, decided now. One that is
 * not this account's, or is about something it may no longer see, answers `unavailable` and no more.
 */
export function pushOpenProgram(request: Request, noticeId: string): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      if (!isPushId(noticeId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const database = yield* RequestDatabase
      const opened = yield* database.use((db) => openPushNotice(db, resolution.principal, noticeId))
      return workspaceJsonResponse(
        opened.state === 'unavailable'
          ? { state: opened.state, href: '/home' }
          : {
              state: opened.state,
              kind: opened.kind,
              href: pushNoticeDestination(opened.kind, opened.link),
            },
        resolution,
        request,
        PRIVATE
      )
    })
  )
}

/**
 * POST /api/v1/account/push/activity: the desktop app reports work on its own machine, so the
 * person's phones hear of it. Only a desktop session may: a page in a browser has no such work.
 */
export function pushActivityProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const { environment } = yield* RuntimeConfig
      const origins = desktopTrustedOrigins(environment)
      if (!trustedDesktopWorkspaceRequest(request, origins))
        return yield* Effect.fail(new WorkspaceRouteForbidden())
      const read = yield* readBoundedJsonEffect(request, PUSH_BODY_LIMIT)
      const input = read.ok ? pushActivityInput(read.value) : undefined
      if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      // Nothing is written while no push service has its keys.
      if (!pushPlatformsOf(pushKeys(environment)).length)
        return workspaceJsonResponse({ sent: 0 }, resolution, request, PRIVATE)
      const sent = yield* settledStep(() =>
        notifyOnceRecorded([{ ...input, userId: resolution.principal.userId }])
      )
      return workspaceJsonResponse({ sent }, resolution, request, PRIVATE)
    })
  )
}
