// Test access to the runtime session event journal (harness/events.ts): tests that tamper with
// stored records, or seed many at once, read and rewrite the journal through these.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { SESSION_EVENTS_FILE } from '../../shell/src/dev-runtime/harness/events'

// oxlint-disable-next-line typescript/no-explicit-any -- stored records are tampered with freely
type StoredRecord = Record<string, any>

export const sessionEventsFile = (dataDir: string): string => join(dataDir, SESSION_EVENTS_FILE)

/** The records the journal holds, in file order, each line's evictions applied. */
export function readSessionEventRecords(dataDir: string): StoredRecord[] {
  const [, ...lines] = readFileSync(sessionEventsFile(dataDir), 'utf8').split('\n')
  let records: StoredRecord[] = []
  for (const text of lines) {
    if (!text) continue
    const line = JSON.parse(text) as { add: StoredRecord; drop?: string[] }
    if (line.drop) {
      const scope = JSON.stringify(line.add.scope)
      const drop = new Set(line.drop)
      records = records.filter(
        (record) => !drop.has(record.eventId) || JSON.stringify(record.scope) !== scope
      )
    }
    records.push(line.add)
  }
  return records
}

/** Rewrites the journal in place as one line per record, as a compaction writes it. */
export function writeSessionEventRecords(dataDir: string, records: readonly StoredRecord[]): void {
  const file = sessionEventsFile(dataDir)
  const [header] = readFileSync(file, 'utf8').split('\n')
  const lines = records.map((record) => JSON.stringify({ add: record }))
  writeFileSync(file, `${[header, ...lines].join('\n')}\n`)
}
