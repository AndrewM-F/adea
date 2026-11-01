import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * How many migrations the folder's journal lists up to and including `tag`. The tag must be a
 * journal tag exactly (`0072_device_lead_profile_pin`): a number, a prefix or a typo is refused
 * rather than guessed, so an operator can never stop somewhere unintended.
 */
export function migrationCountThrough(migrationsFolder: string, tag: string): number {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'))
  const tags: unknown[] = Array.isArray(journal?.entries)
    ? journal.entries.map((entry: { tag?: unknown }) => entry.tag)
    : []
  const index = tags.indexOf(tag)
  if (index < 0) throw new Error('Migration target is not a tag in the migration journal')
  return index + 1
}
