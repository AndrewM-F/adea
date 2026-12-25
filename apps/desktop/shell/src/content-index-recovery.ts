import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const CONTENT_ID_PATTERN =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/
// One `"id":{...}` entry of the index. Records are flat, so its braces hold no others.
const ENTRY = /"([0-9a-f-]{32,36})":(\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\})/g

const sealedFile = (contentDir: string, id: string) => join(contentDir, `${id}.sealed`)

function stored(contentDir: string, id: string): boolean {
  return lstatSync(sealedFile(contentDir, id), { throwIfNoEntry: false }) !== undefined
}

/**
 * The records still whole in the damaged index files that were kept, newest file first, for the
 * sealed text that is still here. A sealed file does not say which workspace owns it, so one whose
 * record is lost gets none: it stays where it is, and no workspace is shown it.
 */
export function keptContentRecords(contentDir: string): Record<string, unknown> {
  const records: Record<string, unknown> = {}
  const kept = readdirSync(contentDir)
    .filter((name) => /^index\.json\.corrupt-\d+$/.test(name))
    .toSorted()
    .toReversed()
  for (const name of kept)
    for (const [, id, text] of readFileSync(join(contentDir, name), 'utf8').matchAll(ENTRY)) {
      if (!id || !text || Object.hasOwn(records, id)) continue
      try {
        const record = JSON.parse(text) as Record<string, unknown>
        if (
          record.id === id &&
          CONTENT_ID_PATTERN.test(id) &&
          typeof record.workspaceId === 'string' &&
          record.workspaceId &&
          Number.isSafeInteger(record.revision) &&
          Number(record.revision) > 0 &&
          stored(contentDir, id)
        )
          records[id] = record
      } catch {
        // This record is damaged too.
      }
    }
  return records
}

/** Drops the records of deletes that were stopped after their sealed file went. */
export function dropDeletedRecords(contentDir: string, index: Record<string, unknown>): boolean {
  const deleted = Object.keys(index).filter(
    (id) => CONTENT_ID_PATTERN.test(id) && !stored(contentDir, id)
  )
  for (const id of deleted) delete index[id]
  return deleted.length > 0
}
