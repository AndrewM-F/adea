// Skills manager failures and how they cross the Dev Runtime channel. Messages may quote a source
// URL or a git error, so they are redacted and bounded before they leave the shell.
import type { SkillErrorCode } from '../../../../../../packages/types/src/dev-runtime'

export class SkillError extends Error {
  readonly code: SkillErrorCode
  readonly retryAfterMs: number | undefined

  constructor(code: SkillErrorCode, message: string, retryAfterMs?: number) {
    super(redactSecrets(message))
    this.name = 'SkillError'
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

// Fake-token fixtures elsewhere are built by concatenation; these are patterns, not tokens.
const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g,
  /\bglpat-[A-Za-z0-9_-]{8,}/g,
  /\b(?:x-access-token|oauth2|gitlab-ci-token):[^@\s/]+@/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
]

// Credentials in URLs (`scheme://user:secret@host`) and token-shaped strings, removed.
export function redactSecrets(text: string): string {
  let out = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@')
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, '***')
  return out.replace(/\p{Cc}+/gu, ' ').slice(0, 512) || 'skills operation failed'
}

const CHANNEL_CODES: Readonly<Record<SkillErrorCode, string>> = {
  cancelled: 'cancelled',
  conflict: 'name_collision',
  'unsafe-path': 'path_denied',
  'unsupported-harness': 'unsupported_capability',
  upstream: 'unavailable',
  offline: 'unavailable',
  'rate-limited': 'limit_exceeded',
  'stale-plan': 'stale_version',
}

/** The Dev Runtime error a provider throws for a skills failure. */
export function toChannelError(error: unknown) {
  const failure =
    error instanceof SkillError
      ? error
      : error instanceof Error && error.name === 'AbortError'
        ? new SkillError('cancelled', 'cancelled')
        : new SkillError('upstream', error instanceof Error ? error.message : String(error))
  return {
    code: CHANNEL_CODES[failure.code],
    retryable:
      failure.code === 'offline' || failure.code === 'rate-limited' || failure.code === 'upstream',
    message: failure.message,
    remediation: {
      action: failure.code,
      ...(failure.retryAfterMs === undefined
        ? {}
        : { parameters: { retryAfterMs: String(Math.ceil(failure.retryAfterMs)) } }),
    },
  }
}
