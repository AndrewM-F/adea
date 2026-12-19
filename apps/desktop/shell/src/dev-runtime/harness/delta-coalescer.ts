// First reply text goes out at once; the rest of a streamed reply is batched (adea#449).
//
// A harness streams its reply as many small `agent_message_chunk` updates (Claude Code sends
// roughly one per token). Each one became its own `turn.assistant_delta` event: validated against
// the session's retained events, journaled and pushed to every reader. The first chunk of each
// message is handed on immediately, so the first visible text never waits on a batch window.
// Later chunks of the same message are joined and handed on when the window ends, when the batch
// is large, or before any other update, so order is kept exactly: a tool call, a permission
// request or the turn's end is never seen ahead of text the harness sent before it. Text is only
// joined, never dropped, reordered or changed. Updates other than text chunks pass straight
// through, failures included.

/** How long later chunks of a message wait to be joined. Below one 30 Hz frame. */
const DELTA_COALESCE_WINDOW_MS = 24
/** A batch is handed on once it holds this many characters, whatever the window. */
const DELTA_COALESCE_MAX_CHARS = 4_096

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The text of a reply chunk the producer would record, or undefined for any other update. */
function chunkText(update: unknown): string | undefined {
  if (!isRecord(update) || update['sessionUpdate'] !== 'agent_message_chunk') return undefined
  const content = update['content']
  if (!isRecord(content) || content['type'] !== 'text') return undefined
  const text = content['text']
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

function messageKey(update: Json): string {
  const id = update['messageId']
  return typeof id === 'string' ? `id:${id}` : 'unnamed'
}

export type DeltaCoalescer = Readonly<{
  push(update: unknown): void
  /** Hands on any batched text now. */
  flush(): void
  /** Flushes and stops batching: every later update passes straight through. */
  close(): void
}>

export function createDeltaCoalescer(input: {
  deliver: (update: unknown) => void
  windowMs?: number
  maxChars?: number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}): DeltaCoalescer {
  const windowMs = input.windowMs ?? DELTA_COALESCE_WINDOW_MS
  const maxChars = input.maxChars ?? DELTA_COALESCE_MAX_CHARS
  const setTimer =
    input.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms)
      ;(timer as { unref?: () => void }).unref?.()
      return timer
    })
  const clearTimer =
    input.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  /** Messages whose first chunk already went out, in the current turn. */
  const started = new Set<string>()
  let pending: { key: string; first: Json; texts: string[]; chars: number } | undefined
  let timer: unknown
  let closed = false

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    const batch = pending
    if (!batch) return
    pending = undefined
    const content = batch.first['content'] as Json
    input.deliver({ ...batch.first, content: { ...content, text: batch.texts.join('') } })
  }

  return {
    push(update) {
      const text = chunkText(update)
      if (closed || text === undefined) {
        flush()
        input.deliver(update)
        // A finished prompt ends the turn: the next turn's first text goes out at once again.
        if (isRecord(update) && update['sessionUpdate'] === 'prompt_response') started.clear()
        return
      }
      const chunk = update as Json
      const key = messageKey(chunk)
      if (!started.has(key)) {
        flush()
        started.add(key)
        input.deliver(update)
        return
      }
      if (pending && pending.key !== key) flush()
      if (!pending) pending = { key, first: chunk, texts: [], chars: 0 }
      pending.texts.push(text)
      pending.chars += text.length
      if (pending.chars >= maxChars) {
        flush()
        return
      }
      if (timer === undefined)
        timer = setTimer(() => {
          timer = undefined
          flush()
        }, windowMs)
    },
    flush,
    close() {
      flush()
      closed = true
    },
  }
}
