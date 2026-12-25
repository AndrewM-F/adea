// A replay store for sealed Dev requests that outlives `adea serve` (round-2 N3). The protocol's
// in-memory store forgets every reservation when serve restarts, so an envelope recorded on the
// network could run again within its lifetime. This one keeps each reservation in an owner-only
// file in serve's data directory until it expires (plus the protocol's clock skew), and refuses a
// new one when the file is full rather than forgetting an old one early.
import { readFileSync } from 'node:fs'

import {
  MAX_RELAY_CLOCK_SKEW_MS,
  type RelayReplayReservation,
  type RelayReplayStore,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { writeFileDurably } from '../durable-file'

/** The most reservations kept at once; a request beyond it is refused until older ones expire. */
export const PERSISTENT_REPLAY_MAX = 20_000

/** The reservation could not be kept: too many are, or the disk refused it. Nothing ran. */
export class PersistentReplayFullError extends Error {
  constructor() {
    super('PEER_DEV_REPLAY_FULL')
    this.name = 'PersistentReplayFullError'
  }
}

type Entry = Readonly<{ id: string; expiresAt: number }>

const id = (reservation: RelayReplayReservation) =>
  `${reservation.senderKeyId}\0${reservation.nonce}\0${reservation.commandId}`

export function createPersistentReplayStore(path: string): RelayReplayStore {
  let entries: Entry[] | undefined
  const load = (): Entry[] => {
    if (entries) return entries
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as { v?: unknown; entries?: unknown }
      entries =
        value.v === 1 && Array.isArray(value.entries)
          ? value.entries.filter(
              (entry): entry is Entry =>
                typeof (entry as Entry)?.id === 'string' &&
                typeof (entry as Entry).expiresAt === 'number'
            )
          : []
    } catch {
      entries = []
    }
    return entries
  }
  return {
    async reserve(reservation, now) {
      const at = now.getTime()
      const live = load().filter((entry) => entry.expiresAt + MAX_RELAY_CLOCK_SKEW_MS > at)
      // Any reuse of the sender's nonce or command id is a replay, whatever the envelope says.
      const key = id(reservation)
      const [sender, nonce] = key.split('\0')
      if (
        live.some((entry) => {
          const [s, n, c] = entry.id.split('\0')
          return s === sender && (n === nonce || c === reservation.commandId)
        })
      ) {
        entries = live
        return 'duplicate'
      }
      if (live.length >= PERSISTENT_REPLAY_MAX) throw new PersistentReplayFullError()
      const next = [...live, { id: key, expiresAt: Date.parse(reservation.expiresAt) }]
      try {
        writeFileDurably(path, `${JSON.stringify({ v: 1, entries: next })}\n`, {
          mode: 0o600,
          directoryMode: 0o700,
        })
      } catch {
        // The request is refused, so it is not remembered as one that ran.
        throw new PersistentReplayFullError()
      }
      entries = next
      return 'first'
    },
  }
}
