import type { ArtifactSummary } from '@adea-ai/types'

/**
 * How many artifacts the workspace list holds.
 *
 * The artifact list is a page now instead of the workspace's whole history, which grew with every
 * task execution. This is the server's page cap, and the most ids one backfill read may name.
 */
export const ARTIFACT_PAGE_LIMIT = 200

/**
 * The referenced artifact ids the loaded list does not hold, in reference order and without
 * repeats.
 *
 * The list is what every attachment row looks an artifact up in, so an id it does not hold is one
 * that would render "Unavailable Artifact". This is the diff that says which ids to read; the
 * caller asks for them and merges the answer into the same list.
 */
export function missingArtifactIds(
  referenced: readonly string[],
  loaded: readonly ArtifactSummary[]
): readonly string[] {
  if (referenced.length === 0) return []
  const held = new Set(loaded.map(({ id }) => id))
  const missing: string[] = []
  for (const id of referenced) {
    if (held.has(id)) continue
    held.add(id)
    missing.push(id)
  }
  return missing
}

/** Newest first, as the paged read orders its rows: `(created_at, id)` descending. */
function newestFirst(left: ArtifactSummary, right: ArtifactSummary) {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1
  return left.id < right.id ? 1 : left.id > right.id ? -1 : 0
}

/**
 * The loaded list with the fetched artifacts merged in, newest first and one row per id.
 *
 * This is the whole trick of the backfill: the read adds rows to the one list every consumer
 * already reads, so an attachment resolves without any consumer knowing the list is paged, and
 * without a second lookup table beside it. A fetched row replaces the loaded row of the same id,
 * because the read is the later one; `loaded` itself comes back when the read brought nothing new,
 * so a backfill that changes nothing wakes no reader.
 */
export function mergeArtifactPage(
  loaded: readonly ArtifactSummary[],
  fetched: readonly ArtifactSummary[]
): readonly ArtifactSummary[] {
  if (fetched.length === 0) return loaded
  const fetchedById = new Map(fetched.map((artifact) => [artifact.id, artifact]))
  let replaced = false
  const merged = loaded.map((artifact) => {
    const replacement = fetchedById.get(artifact.id)
    if (replacement === undefined || replacement === artifact) return artifact
    replaced = true
    return replacement
  })
  const held = new Set(loaded.map(({ id }) => id))
  const added = fetched.filter(({ id }) => !held.has(id)).toSorted(newestFirst)
  if (!replaced && added.length === 0) return loaded
  return [...merged, ...added]
}

/** Append a page in server order, without repeating a previously loaded or by-ID row. */
export function appendArtifactPage(
  loaded: readonly ArtifactSummary[],
  older: readonly ArtifactSummary[]
): readonly ArtifactSummary[] {
  if (older.length === 0) return loaded
  const seen = new Set(loaded.map(({ id }) => id))
  const added = older.filter(({ id }) => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
  return added.length === 0 ? loaded : [...loaded, ...added]
}
