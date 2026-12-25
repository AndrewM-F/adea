import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'
import type { RoamSessionOps, RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { createEffect, createMemo, createSignal } from 'solid-js'

import type { HomeApproval, HomeRow } from '../home-widget-kit'
import { requestSubject, requestTitle } from './request-text'
import { followRoamOp } from './session-follow'

/**
 * How many requests wait for this person, kept current across their devices. Undefined until
 * known, and again when the source stops: `ended` is true then.
 */
export function createRoamWaiting(roam: () => RoamConnection<RoamInboxOps> | undefined) {
  const [waiting, setWaiting] = createSignal<number>()
  const [ended, setEnded] = createSignal(false)
  // A memo: the host's services are made again on every read, with the same connection in them.
  createEffect(createMemo(roam), (connection) => {
    setWaiting(undefined)
    setEnded(false)
    return connection?.watch(
      'inbox.watch',
      {},
      {
        onEvent: (event) => setWaiting(event.waiting),
        onEnd: () => {
          setWaiting(undefined)
          setEnded(true)
        },
      }
    )
  })
  return Object.assign(() => waiting(), { ended: () => ended() })
}

/**
 * The requests themselves, for Home: the first page of those that wait for this person. `failed`
 * while they have never been read and the last try did not succeed.
 */
export function createRoamRequests(roam: () => RoamConnection<RoamInboxOps> | undefined) {
  const [requests, setRequests] = createSignal<readonly RoamRequest[]>([])
  const [failed, setFailed] = createSignal(false)
  createEffect(createMemo(roam), (connection) => {
    setRequests([])
    setFailed(false)
    let latest = 0
    let known = false
    const read = async (waiting: number) => {
      const mine = ++latest
      try {
        // Nothing waits, as the bell already says: there is no list to read.
        const { rows } =
          waiting === 0
            ? { rows: [] }
            : await connection!.call('inbox.list', { section: 'waiting', limit: 100 })
        if (mine !== latest) return
        known = true
        setFailed(false)
        // The list also has the requests that only someone else may answer.
        setRequests(rows.filter(({ canAnswer }) => canAnswer))
      } catch {
        // What an earlier read found stays.
        if (mine === latest && !known) setFailed(true)
      }
    }
    const stop = connection?.watch(
      'inbox.watch',
      {},
      { onEvent: ({ waiting }) => void read(waiting), onEnd: () => !known && setFailed(true) }
    )
    return () => {
      latest += 1
      stop?.()
    }
  })
  return Object.assign(() => requests(), { failed: () => failed() })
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

/** The sessions with a run in them, for Home; `failed` when the list ended before it was read. */
export function createRoamRuns(roam: () => RoamConnection<RoamSessionOps> | undefined) {
  const sessions = followRoamOp(createMemo(roam), 'sessions.list', () => ({}))
  return Object.assign(() => (sessions.value()?.sessions ?? []).filter(({ busy }) => busy > 0), {
    failed: () => sessions.ended() !== undefined && sessions.value() === undefined,
  })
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
