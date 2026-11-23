import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// Writes reach the database through packages/db, which opens its own transaction for every
// multi-statement write (`inTransaction`, `database.transaction`). The application code calls a write
// method on a database handle nowhere, so no write can run outside a transaction it owns from here.
const src = join(import.meta.dir, '../src')

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('application writes reach the database through packages/db', () => {
  test('no application file calls insert, update or delete on a database handle', () => {
    const pattern = /\b(database|db|transaction|tx|client)\.(insert|update|delete)\(/
    const direct = files(src)
      .filter((path) => pattern.test(readFileSync(path, 'utf8')))
      .map((path) => relative(src, path))
    expect(direct).toEqual([])
  })
})
