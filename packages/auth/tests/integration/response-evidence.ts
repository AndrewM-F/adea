// Failure evidence for the built-Worker harness. It never echoes response text or header
// values: a successful sign-up or sign-in body carries a session token, so only the status,
// normalized header categories and a fixed body category leave this function.

/** What an auth route answered, as the harness captured it. */
export interface ResponseLike {
  readonly status: number
  readonly text?: string | null
  readonly headers?: Readonly<Record<string, string | undefined>> | null
}

/** The failure evidence the harness reports for one response: no response text, no header values. */
export interface ResponseEvidence {
  readonly status: number
  readonly connection: 'absent' | 'keep-alive' | 'close' | 'other'
  readonly cacheControl: 'absent' | 'no-store' | 'other'
  readonly bodyCategory: 'empty' | 'success' | `error:${string}` | 'error'
}

// Codes the harness can receive from the auth routes. Any other code is reported as `error`,
// so a new or unexpected code adds an entry here rather than becoming an echo path.
const knownErrorCodes: ReadonlySet<string> = new Set([
  'EMAIL_NOT_VERIFIED',
  'INVALID_EMAIL_OR_PASSWORD',
  'INVALID_TOKEN',
  'USER_ALREADY_EXISTS',
])

function bodyCategoryOf(result: ResponseLike): ResponseEvidence['bodyCategory'] {
  const text = result.text ?? ''
  if (text.length === 0) return 'empty'
  if (result.status >= 200 && result.status < 300) return 'success'
  let code: unknown
  try {
    code = (JSON.parse(text) as { code?: unknown }).code
  } catch {
    code = undefined
  }
  return typeof code === 'string' && knownErrorCodes.has(code) ? `error:${code}` : 'error'
}

function connectionCategory(value: string | undefined | null): ResponseEvidence['connection'] {
  if (value === undefined || value === null) return 'absent'
  const normalized = String(value).trim().toLowerCase()
  if (normalized === 'keep-alive' || normalized === 'close') return normalized
  return 'other'
}

function cacheControlCategory(value: string | undefined | null): ResponseEvidence['cacheControl'] {
  if (value === undefined || value === null) return 'absent'
  return String(value).toLowerCase().includes('no-store') ? 'no-store' : 'other'
}

export function describeResponse(result: ResponseLike): ResponseEvidence {
  return {
    status: result.status,
    connection: connectionCategory(result.headers?.connection),
    cacheControl: cacheControlCategory(result.headers?.['cache-control']),
    bodyCategory: bodyCategoryOf(result),
  }
}
