// Quick open's file index (`dev.files.find`): every file path in a worktree, listed by ripgrep
// (`rg --files`, so .gitignore and the other ignore files apply, as for content search) and
// ranked by a fuzzy match on the host, so the picker covers the whole worktree rather than the
// folders the tree happens to have loaded. Zed's file finder and T3 Code's picker work the same
// way.
//
// Bounded like content search: a capped path count and output size, a timeout, and a short-lived
// cache per worktree generation so typing a query does not walk the tree once per keystroke.

import { childEnvPath } from '../../env-path'

/** Paths kept from one walk. A worktree with more lists the first ones ripgrep reports. */
const FIND_PATH_CAP = 200_000
/** Bytes of `rg --files` output read from one walk. */
const FIND_OUTPUT_BYTES_CAP = 32 * 1024 * 1024
const FIND_TIMEOUT_MS = 15_000
/** How long one walk answers later queries for the same worktree generation. */
const FIND_CACHE_MS = 5_000
/** Results one query returns at most. */
export const FIND_RESULT_CAP = 200

export type PathLister = (canonicalRoot: string) => Promise<readonly string[]>

/** Lists a worktree's files with ripgrep: hidden files included, `.git` excluded. */
export function ripgrepPathLister(rgPath: string): PathLister {
  return async (canonicalRoot) => {
    const proc = Bun.spawn(
      [rgPath, '--files', '--no-config', '--hidden', '--glob', '!.git', '--null'],
      {
        cwd: canonicalRoot,
        env: {
          PATH: childEnvPath(),
          HOME: process.env.HOME ?? '/',
          LC_ALL: 'C',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
      }
    )
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // Already exited.
      }
    }, FIND_TIMEOUT_MS)
    timer.unref?.()
    const paths: string[] = []
    const decoder = new TextDecoder()
    let buffered = ''
    let read = 0
    try {
      const reader = proc.stdout.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        read += value.byteLength
        buffered += decoder.decode(value, { stream: true })
        let end = buffered.indexOf('\0')
        while (end !== -1) {
          const path = buffered.slice(0, end).replace(/^\.\//, '')
          buffered = buffered.slice(end + 1)
          end = buffered.indexOf('\0')
          if (path.length > 0 && !path.startsWith('..')) paths.push(path)
        }
        if (paths.length >= FIND_PATH_CAP || read >= FIND_OUTPUT_BYTES_CAP) {
          try {
            proc.kill()
          } catch {
            // Already exiting.
          }
          break
        }
      }
    } finally {
      clearTimeout(timer)
    }
    return paths.slice(0, FIND_PATH_CAP)
  }
}

/** Characters that start a word in a path: a match right after one scores higher. */
const BOUNDARY = new Set(['/', '-', '_', '.', ' '])

/**
 * In-order, case-insensitive subsequence score, or undefined when `needle` is not a
 * subsequence. Runs of consecutive characters, matches after a word boundary and matches inside
 * the file name score higher. The same scoring the Files pane uses over loaded paths.
 */
export function fuzzyPathScore(candidate: string, needle: string): number | undefined {
  const filenameStart = candidate.lastIndexOf('/') + 1
  const leftmost = scoreFrom(candidate, needle, 0, filenameStart)
  if (leftmost === undefined) return undefined
  // The leftmost match spends the first letters on the folders: the text as typed, or a match
  // inside the file name, counts when it is better.
  const inName = candidate.indexOf(needle, filenameStart)
  const typed = inName === -1 ? candidate.lastIndexOf(needle) : inName
  const later = scoreFrom(candidate, needle, typed === -1 ? filenameStart : typed, filenameStart)
  const whole = typed === filenameStart && typed + needle.length === candidate.length
  return Math.max(leftmost, later ?? 0) + (whole ? 10 : 0)
}

function scoreFrom(
  candidate: string,
  needle: string,
  start: number,
  filenameStart: number
): number | undefined {
  let score = 0
  let at = 0
  let previous = -2
  for (let index = start; index < candidate.length && at < needle.length; index += 1) {
    if (candidate[index] !== needle[at]) continue
    if (index === previous + 1) score += 8
    if (index === 0 || BOUNDARY.has(candidate[index - 1] as string)) score += 10
    if (index >= filenameStart) score += 6
    score += 1
    previous = index
    at += 1
  }
  return at < needle.length ? undefined : score
}

/** The best `limit` paths for `query`: highest score, then shorter, then alphabetical. */
export function rankPaths(paths: readonly string[], query: string, limit: number): string[] {
  const needle = query.toLowerCase().replace(/\s+/g, '')
  if (needle.length === 0) return []
  const scored: Array<{ path: string; score: number }> = []
  for (const path of paths) {
    const score = fuzzyPathScore(path.toLowerCase(), needle)
    if (score !== undefined) scored.push({ path, score })
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      left.path.length - right.path.length ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  )
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.path)
}

/** One cached walk per worktree generation, reused for `FIND_CACHE_MS`. */
export function createPathIndex(options: {
  list: PathLister
  now?: () => number
  ttlMs?: number
}): {
  find(input: {
    worktreeId: string
    generation: number
    canonicalRoot: string
    query: string
    limit: number
  }): Promise<string[]>
} {
  const now = options.now ?? Date.now
  const ttl = options.ttlMs ?? FIND_CACHE_MS
  const cache = new Map<
    string,
    { generation: number; at: number; paths: Promise<readonly string[]> }
  >()
  return {
    async find(input) {
      const cached = cache.get(input.worktreeId)
      let paths: Promise<readonly string[]>
      if (cached && cached.generation === input.generation && now() - cached.at < ttl) {
        paths = cached.paths
      } else {
        paths = options.list(input.canonicalRoot)
        cache.set(input.worktreeId, { generation: input.generation, at: now(), paths })
        const forget = () => {
          if (cache.get(input.worktreeId)?.paths === paths) cache.delete(input.worktreeId)
        }
        // A failed walk is not cached.
        paths.catch(forget)
        // An expired walk is dropped, not kept until the next search: it can hold up to
        // FIND_PATH_CAP paths for every worktree ever searched.
        setTimeout(forget, ttl).unref?.()
      }
      return rankPaths(await paths, input.query, Math.min(input.limit, FIND_RESULT_CAP))
    },
  }
}
