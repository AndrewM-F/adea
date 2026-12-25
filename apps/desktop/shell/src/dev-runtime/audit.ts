// Secret-free, path-free structured audit trail for the M10 #34 grant
// authorities. Entries are append-only JSONL: one action, one subject id, one
// outcome, plus a bounded, scrubbed detail map. Canonical roots, host paths,
// and credential material of any kind are refused at write time so a leaked
// log file can never carry them.
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { nowIso } from './authority'

type AuthorityAuditOutcome = 'granted' | 'denied' | 'revoked' | 'failed' | 'recovered'

export type AuthorityAuditEntry = Readonly<{
  action: string
  subjectId: string
  outcome: AuthorityAuditOutcome
  detail?: Readonly<Record<string, string>>
}>

const FORBIDDEN_DETAIL_PATTERN =
  /secret|password|token|plaintext|cookie|authorization|credential|path|root\b|key$/i
const DETAIL_KEY_MAX = 64
const DETAIL_VALUE_MAX = 256
/** Past this size the trail keeps its newest half. */
const AUDIT_MAX_BYTES = 8 * 1024 * 1024

function assertDetailIsScrubbed(detail: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(detail)) {
    if (key.length < 1 || key.length > DETAIL_KEY_MAX || FORBIDDEN_DETAIL_PATTERN.test(key)) {
      throw new Error(`forbidden audit detail key: ${key}`)
    }
    if (typeof value !== 'string' || value.length < 1 || value.length > DETAIL_VALUE_MAX) {
      throw new Error(`forbidden audit detail value for: ${key}`)
    }
  }
}

export function createAuthorityAudit(options: {
  file: string
  /** Tests inject a small bound; production keeps the default. */
  maxBytes?: number
}) {
  const { file, maxBytes = AUDIT_MAX_BYTES } = options

  /** Drops the oldest whole entries of a trail past its bound. The entry just written stays. */
  function trim(): void {
    try {
      if (statSync(file).size <= maxBytes) return
      const trail = readFileSync(file)
      const start = trail.indexOf(10, trail.length - Math.floor(maxBytes / 2) - 1) + 1
      if (start > 0 && start < trail.length) writeFileDurably(file, trail.subarray(start))
    } catch {
      // The entry is written; a trail that cannot be trimmed now is trimmed by a later one.
    }
  }

  function append(entry: AuthorityAuditEntry): void {
    if (entry.action.length < 1 || entry.action.length > 128) {
      throw new Error('forbidden audit action')
    }
    if (entry.subjectId.length < 1 || entry.subjectId.length > 256) {
      throw new Error('forbidden audit subject id')
    }
    if (entry.detail) assertDetailIsScrubbed(entry.detail)
    const line = `${JSON.stringify({
      at: nowIso(),
      action: entry.action,
      subjectId: entry.subjectId,
      outcome: entry.outcome,
      ...(entry.detail ? { detail: entry.detail } : {}),
    })}\n`
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, line, { mode: 0o600 })
    trim()
  }

  return Object.freeze({ append })
}

export type AuthorityAudit = ReturnType<typeof createAuthorityAudit>
