import { createClientRequestId } from './request-id'
import { textSignature } from './text-signature'

const KEPT = 'adea.unanswered-creates.v1'
/** After a day the same words are more likely a second one than the same try. */
const KEPT_MS = 24 * 60 * 60_000
const LIMIT = 32

type Kept = Readonly<Record<string, Readonly<{ key: string; at: number }>>>

const browserStorage = () => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function read(storage: Storage | undefined, now: number): Kept {
  try {
    const kept = JSON.parse(storage?.getItem(KEPT) ?? '{}') as Kept
    return Object.fromEntries(
      Object.entries(kept).filter(
        ([, entry]) => typeof entry?.key === 'string' && entry.at <= now && now - entry.at < KEPT_MS
      )
    )
  } catch {
    return {}
  }
}

function write(storage: Storage | undefined, kept: Kept) {
  try {
    storage?.setItem(KEPT, JSON.stringify(Object.fromEntries(Object.entries(kept).slice(-LIMIT))))
  } catch {
    // Without room the keys last as long as this window.
  }
}

const nameOf = (kind: string, content: unknown) =>
  `${kind}:${textSignature(JSON.stringify(content) ?? '')}`

/**
 * The request key of a create until its outcome is known, also over a restart: the same words sent
 * again are the same request, which the server answers with what it already made. Only a signature
 * of the words is stored.
 */
export function createKeptRequestKeys(
  storage: Storage | undefined = browserStorage(),
  now: () => number = Date.now
) {
  // For a window whose storage refuses the write.
  const here = new Map<string, string>()
  return {
    key(kind: string, content: unknown): string {
      const name = nameOf(kind, content)
      const kept = read(storage, now())
      const known = kept[name]?.key ?? here.get(name)
      if (known) return known
      const key = createClientRequestId()
      here.set(name, key)
      write(storage, { ...kept, [name]: { key, at: now() } })
      return key
    },
    /** It was made: the same words again are another one. */
    done(kind: string, content: unknown) {
      const name = nameOf(kind, content)
      here.delete(name)
      const { [name]: _made, ...kept } = read(storage, now())
      write(storage, kept)
    },
  }
}

export const keptRequestKeys = createKeptRequestKeys()

/** Runs a create under its kept request key, and forgets the key once it is known to be made. */
export async function createOnce<Result>(
  kind: string,
  content: unknown,
  run: (idempotencyKey: string) => Promise<Result>
): Promise<Result> {
  const result = await run(keptRequestKeys.key(kind, content))
  keptRequestKeys.done(kind, content)
  return result
}
