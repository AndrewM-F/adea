// Turns a lane's CDP console, log, exception and network events into the pane's diagnostics.
// Everything here is untrusted page content: it is bounded and stored as text, never run.
// Network URLs keep only origin and path, so a query token never lands in the list.

export type PageDiagnostic = Readonly<{
  level: 'info' | 'warning' | 'error'
  category: 'console' | 'network'
  message: string
}>

const MAX_MESSAGE = 4096
const MAX_TRACKED_REQUESTS = 512

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Bounds a join without building the untrusted tail past the message cap. */
function boundedParts(parts: readonly string[]): string {
  let length = 0
  for (const part of parts) {
    length += part.length
    if (length > MAX_MESSAGE) break
  }
  if (length <= MAX_MESSAGE) return parts.join('')
  let out = ''
  let remaining = MAX_MESSAGE - 1
  for (const part of parts) {
    if (remaining <= 0) break
    if (part.length <= remaining) {
      out += part
      remaining -= part.length
    } else {
      out += part.slice(0, remaining)
      remaining = 0
    }
  }
  return `${out}…`
}

/**
 * A console message bounded to one diagnostic row. Large argument arrays and strings stop
 * being read as soon as the prefix fills the cap, so page payloads are never fully joined first.
 */
function boundedConsoleMessage(type: string, args: unknown): string {
  let out = ''
  let overflow = false
  const append = (chunk: string): boolean => {
    if (overflow) return false
    const room = MAX_MESSAGE - out.length
    if (chunk.length <= room) {
      out += chunk
      return true
    }
    const keep = MAX_MESSAGE - 1 - out.length
    if (keep > 0) out += chunk.slice(0, keep)
    else if (out.length > MAX_MESSAGE - 1) out = out.slice(0, MAX_MESSAGE - 1)
    overflow = true
    return false
  }
  if (!append(type) || !append(': ')) return overflow ? `${out}…` : out
  if (Array.isArray(args)) {
    for (let index = 0; index < args.length; index += 1) {
      if (index > 0 && !append(' ')) break
      if (overflow || !append(remoteText(args[index]))) break
    }
  }
  return overflow ? `${out}…` : out
}

/** Origin and path only: a query string or fragment can carry a token. */
export function diagnosticUrl(value: unknown): string {
  const raw = text(value)
  if (!raw) return 'unknown URL'
  try {
    const url = new URL(raw)
    if (url.protocol === 'data:' || url.protocol === 'blob:') return `${url.protocol} URL`
    const origin = url.origin
    const pathname = url.pathname
    if (origin.length >= 1024) return origin.slice(0, 1024)
    if (origin.length + pathname.length <= 1024) return origin + pathname
    return origin + pathname.slice(0, 1024 - origin.length)
  } catch {
    return 'unparsable URL'
  }
}

/** A remote object or a primitive, as console text. */
function remoteText(value: unknown): string {
  if (typeof value === 'string') return value
  const object = record(value)
  const primitive = object.value
  if (typeof primitive === 'string') return primitive
  if (primitive !== undefined && primitive !== null && typeof primitive !== 'object')
    return String(primitive)
  if (typeof object.description === 'string') return object.description
  if (object.type === 'undefined') return 'undefined'
  if (object.subtype === 'null') return 'null'
  return typeof object.type === 'string' ? object.type : ''
}

function consoleLevel(type: string): PageDiagnostic['level'] {
  if (type === 'error' || type === 'assert') return 'error'
  if (type === 'warning' || type === 'warn') return 'warning'
  return 'info'
}

/**
 * One translator per lane: it remembers in-flight request URLs (bounded) so a failed load can
 * name what failed.
 */
export function createPageDiagnostics() {
  const requests = new Map<string, string>()

  function remember(requestId: unknown, url: unknown): void {
    if (typeof requestId !== 'string') return
    requests.delete(requestId)
    requests.set(requestId, diagnosticUrl(url))
    if (requests.size > MAX_TRACKED_REQUESTS)
      requests.delete(requests.keys().next().value as string)
  }

  function forget(requestId: unknown): string | undefined {
    if (typeof requestId !== 'string') return undefined
    const url = requests.get(requestId)
    requests.delete(requestId)
    return url
  }

  return {
    /** The CDP methods this translator reads. */
    methods: [
      'Runtime.consoleAPICalled',
      'Runtime.exceptionThrown',
      'Log.entryAdded',
      'Network.requestWillBeSent',
      'Network.responseReceived',
      'Network.loadingFinished',
      'Network.loadingFailed',
    ] as const,

    translate(method: string, params: unknown): PageDiagnostic | undefined {
      const data = record(params)
      switch (method) {
        case 'Runtime.consoleAPICalled': {
          const type = text(data.type) ?? 'log'
          return {
            level: consoleLevel(type),
            category: 'console',
            message: boundedConsoleMessage(type, data.args),
          }
        }
        case 'Runtime.exceptionThrown': {
          const details = record(data.exceptionDetails)
          const exception = record(details.exception)
          const description =
            text(exception.description) ?? text(details.text) ?? 'Uncaught exception'
          const where = text(details.url)
            ? ` (${diagnosticUrl(details.url)}:${typeof details.lineNumber === 'number' ? details.lineNumber + 1 : '?'})`
            : ''
          return {
            level: 'error',
            category: 'console',
            message: boundedParts([description, where]),
          }
        }
        case 'Log.entryAdded': {
          const entry = record(data.entry)
          // Network log lines repeat what the response events already say, with the URL.
          if (entry.source === 'network') return undefined
          const level = text(entry.level) ?? 'info'
          const message = text(entry.text)
          if (!message) return undefined
          return {
            level: consoleLevel(level),
            category: 'console',
            message: boundedParts([text(entry.source) ?? 'log', ': ', message]),
          }
        }
        case 'Network.requestWillBeSent': {
          remember(data.requestId, record(data.request).url)
          return undefined
        }
        case 'Network.responseReceived': {
          const response = record(data.response)
          const status = typeof response.status === 'number' ? response.status : 0
          if (status < 400) return undefined
          forget(data.requestId)
          const statusText = text(response.statusText)
          return {
            level: status >= 500 ? 'error' : 'warning',
            category: 'network',
            message: boundedParts([
              String(status),
              statusText === undefined ? '' : ' ',
              statusText ?? '',
              ': ',
              diagnosticUrl(response.url),
            ]),
          }
        }
        case 'Network.loadingFinished': {
          forget(data.requestId)
          return undefined
        }
        case 'Network.loadingFailed': {
          const url = forget(data.requestId)
          // A load the page or the lane cancelled is not a failure worth a row.
          if (data.canceled === true) return undefined
          // A document the lane's own policy refused already has its policy row saying why.
          if (data.errorText === 'net::ERR_BLOCKED_BY_CLIENT') return undefined
          const reason = text(data.blockedReason) ?? text(data.errorText) ?? 'unknown error'
          return {
            level: 'error',
            category: 'network',
            message: boundedParts(['request failed (', reason, '): ', url ?? 'unknown URL']),
          }
        }
        default:
          return undefined
      }
    },
  }
}
