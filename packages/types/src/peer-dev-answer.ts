/*
 * How the app asking for Dev work on another machine reads that machine's answer (adea#315), the
 * same way whichever route carried the request: a direct pairing (the desktop shell's
 * dev-runtime/machines/peer-register.ts) or the account relay (the window's desktop-peer-router.ts).
 *
 * Refusals keep their meaning across the hop: a revoked or missing grant is `permission_denied`
 * and is not retried, a machine that cannot be reached or whose app is closed is
 * `remote_unavailable`, and an error the machine's own runtime raised is passed through as it is.
 */
import { decodeError } from './dev-runtime-decoding-common'
import type { DevError } from './dev-runtime-errors'
import { isPeerDevRead } from './peer-dev'

/** A machine's answer to one Dev request, or why there was none. */
export type PeerDevAnswer =
  | Readonly<{ kind: 'answered'; status: number; body: unknown }>
  | Readonly<{
      kind: 'refused'
      /**
       * `revoked`: its grant or key for this app is gone; `view`: it lets this app read only;
       * `pending`: its person has not answered whether this app may control it yet; `outdated`:
       * its Adea is too old to run Dev work for another machine.
       */
      reason:
        | 'revoked'
        | 'no_grant'
        | 'view'
        | 'pending'
        | 'outdated'
        | 'unreachable'
        | 'host_offline'
        | 'busy'
        | 'outcome_unknown'
        | 'invalid'
      code: string
    }>

export type PeerDevRefused = Extract<PeerDevAnswer, { kind: 'refused' }>

const CODE = /^[A-Z_]{1,64}$/

/**
 * A refusal the relay or the machine gave in the clear (`RelayDeviceError`'s code and HTTP
 * status), as a refused answer.
 */
export function peerRefusalFromRelay(code: string, status: number): PeerDevRefused {
  const clean = CODE.test(code) ? code : 'RELAY_UNAVAILABLE'
  const refused = (reason: PeerDevRefused['reason']): PeerDevRefused => ({
    kind: 'refused',
    reason,
    code: clean,
  })
  switch (clean) {
    case 'CONTROL_GRANT_REVOKED':
    case 'RELAY_SENDER_REVOKED':
      return refused('revoked')
    case 'CONTROL_GRANT_REQUIRED':
      return refused('no_grant')
    case 'CONTROL_GRANT_PENDING':
      return refused('pending')
    case 'CONTROL_GRANT_VIEW_ONLY':
      return refused('view')
    case 'PEER_DEV_HOST_OFFLINE':
    case 'RELAY_DEVICE_OFFLINE':
      return refused('host_offline')
    case 'RATE_LIMITED':
    case 'RELAY_DEVICE_BUSY':
      return refused('busy')
    case 'RELAY_OUTCOME_UNKNOWN':
      return refused('outcome_unknown')
  }
  if (status === 0 || status >= 500 || clean === 'RELAY_UNAVAILABLE') return refused('unreachable')
  return refused('invalid')
}

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

/** A refusal from the hop, as the window reads it. */
export function peerRefusalError(answer: PeerDevRefused, name: string): DevError {
  switch (answer.reason) {
    case 'revoked':
      return devError('permission_denied', `${name} no longer lets this computer control it`)
    case 'no_grant':
      return devError('permission_denied', `Ask ${name} to let this computer control it`)
    case 'pending':
      return devError('permission_denied', `Allow this computer on ${name}`, true)
    case 'view':
      return devError('permission_denied', `${name} lets this computer look, not start work`)
    case 'outdated':
      if (answer.code === 'DIRECT_DEV_UNAVAILABLE')
        return devError(
          'capability_unavailable',
          `Enable Dev Runtime on ${name} or update ADEA there.`
        )
      return devError('capability_unavailable', `Update ADEA on ${name}`)
    case 'host_offline':
      return devError('remote_unavailable', `Open ADEA on ${name}`, true)
    case 'busy':
      return devError('remote_unavailable', `${name} is busy; try again in a moment`, true)
    case 'unreachable':
      return devError('remote_unavailable', `${name} cannot be reached`, true)
    case 'outcome_unknown':
      return devError(
        'remote_unavailable',
        `Check the session on ${name} before retrying. ADEA could not confirm the result.`
      )
    default:
      return devError('invalid_state', `${name} refused the request (${answer.code})`)
  }
}

/**
 * The value of the machine's answer, or the error it carries. A `peer.*` operation answers with
 * its own body; a Dev operation answers with the DevReply the machine's runtime produced.
 */
export function unwrapPeerAnswer(answer: PeerDevAnswer, operation: string, name: string): unknown {
  if (answer.kind === 'refused') {
    // A read whose answer was lost changed nothing there: it is asked again like any other.
    if (answer.reason === 'outcome_unknown' && isPeerDevRead(operation))
      throw peerRefusalError({ ...answer, reason: 'unreachable' }, name)
    throw peerRefusalError(answer, name)
  }
  const body = answer.body as Record<string, unknown> | null
  if (answer.status !== 200) {
    const code = typeof body?.code === 'string' ? body.code : 'refused'
    // The machine passed the request on and lost the answer, so the work may have run there.
    if (code === 'RELAY_OUTCOME_UNKNOWN')
      throw peerRefusalError({ kind: 'refused', reason: 'outcome_unknown', code }, name)
    if (answer.status === 404 || code === 'not_found')
      throw devError('not_found', `${name} has no such terminal`)
    if (code === 'stale_generation') throw devError('stale_generation', 'the terminal was replaced')
    if (answer.status === 429 || code === 'busy')
      throw devError('limit_exceeded', `${name} has too many terminals open from here`, true)
    if (answer.status === 413) throw devError('limit_exceeded', 'the request is too large')
    if (answer.status === 503)
      throw devError('remote_unavailable', `${name} cannot run that now`, true)
    throw devError('invalid_state', `${name} refused the request (${code.slice(0, 64)})`)
  }
  if (operation.startsWith('peer.')) return answer.body
  if (!body || typeof body !== 'object') throw devError('corrupt_state', `${name} answered badly`)
  if (body.ok === true && 'value' in body) return body.value
  if (body.ok === false) {
    let error: DevError
    try {
      error = decodeError(body.error)
    } catch {
      throw devError('corrupt_state', `${name} answered badly`)
    }
    // A scope refusal there means this app named the wrong machine: never retried as is.
    throw error
  }
  throw devError('corrupt_state', `${name} answered badly`)
}
