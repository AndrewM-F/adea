// Small local state files another process may change (the CLI, `adea serve`), read on every
// request or round: the parsed value is kept by the file's identity (device, inode, size, mtime,
// ctime). Every read still stats the file, so an external write is seen at once; a successful
// write invalidates it so the next lookup parses and validates the persisted bytes. A failed parse
// is cached only while the file stays unchanged, and fails closed every time.
import { readFileSync, statSync } from 'node:fs'

type Cached<T> =
  | Readonly<{ identity: string; failed: false; value: T }>
  | Readonly<{ identity: string; failed: true; error: unknown }>

export type CachedFileState<T> = Readonly<{
  get(): T
  /** Drops the parsed value so the next read validates what is actually on disk. */
  invalidate(): void
}>

function identityOf(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined
  }
}

export function createCachedFileState<T>(
  options: Readonly<{
    path: string
    /** The value when there is no file yet. */
    missing: () => T
    parse: (text: string) => T
    /** The refusal for a file that cannot be read or parsed; must throw when given to `throw`. */
    unreadable: (error: unknown) => unknown
  }>
): CachedFileState<T> {
  let cached: Cached<T> | undefined
  const load = (identity: string | undefined): T => {
    if (identity !== undefined && cached?.identity === identity) {
      if (cached.failed) throw cached.error
      return cached.value
    }
    let value: T | undefined
    let failure: { error: unknown } | undefined
    try {
      value =
        identity === 'missing'
          ? options.missing()
          : options.parse(readFileSync(options.path, 'utf8'))
    } catch (error) {
      failure = { error: options.unreadable(error) }
    }
    // Cache only a read the file did not change under; a racing writer leaves it uncached.
    if (identity !== undefined && identityOf(options.path) === identity) {
      cached = failure
        ? { identity, failed: true, error: failure.error }
        : { identity, failed: false, value: value! }
    } else {
      cached = undefined
    }
    if (failure) throw failure.error
    return value!
  }
  return {
    get: () => load(identityOf(options.path)),
    invalidate() {
      cached = undefined
    },
  }
}
