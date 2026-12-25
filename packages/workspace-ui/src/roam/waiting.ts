import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'
import type { RoamSessionOps, RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { createEffect, createMemo, createSignal } from 'solid-js'

import type { HomeApproval, HomeRow } from '../home-widget-kit'
import { requestSubject, requestTitle } from './request-model'
import { followRoamOp } from './session-follow'

/**
 * How many requests wait for this person, kept current across their devices. Undefined until
 * known, and again when the source stops.
 */
export function createRoamWaiting(roam: () => RoamConnection<RoamInboxOps> | undefined) {
  const [waiting, setWaiting] = createSignal<number>()
  // A memo: the host's services are made again on every read, with the same connection in them.
  createEffect(createMemo(roam), (connection) => {
    setWaiting(undefined)
    return connection?.watch(
      'inbox.watch',
      {},
      { onEvent: (event) => setWaiting(event.waiting), onEnd: () => setWaiting(undefined) }
    )
  })
  return waiting
}

/** The requests themselves, for Home: the first page of those that wait for this person. */
export function createRoamRequests(roam: () => RoamConnection<RoamInboxOps> | undefined) {
  const [requests, setRequests] = createSignal<readonly RoamRequest[]>([])
  createEffect(createMemo(roam), (connection) => {
    setRequests([])
    let latest = 0
    const read = async () => {
      const mine = ++latest
      try {
        const { rows } = await connection!.call('inbox.list', { section: 'waiting', limit: 100 })
        if (mine === latest) setRequests(rows)
      } catch {
        // The notifications list the same requests and say when they cannot be read.
      }
    }
    const stop = connection?.watch('inbox.watch', {}, { onEvent: () => void read() })
    return () => {
      latest += 1
      stop?.()
    }
  })
  return requests
}

/** A request as Home's Needs you lists it. It is answered where it was asked. */
export const requestNeed = (request: RoamRequest): HomeApproval => ({
  id: `roam-request:${request.request}`,
  who: request.asker,
  title: requestTitle(request),
  detail: requestSubject(request),
  since: new Date(request.raisedAt).toISOString(),
  choices: [],
})

/** The sessions with a run in them, for Home. */
export function createRoamRuns(roam: () => RoamConnection<RoamSessionOps> | undefined) {
  const sessions = followRoamOp(createMemo(roam), 'sessions.list', () => ({}))
  return () => (sessions.value()?.sessions ?? []).filter(({ busy }) => busy > 0)
}

/** A session as Home's Running now lists it. */
export const sessionRun = ({ id, name }: RoamSessionRow): HomeRow => ({
  id: `roam-session:${id}`,
  title: name,
  detail: 'Pi Roam',
  status: 'Working',
  tone: 'accent',
  live: true,
})
