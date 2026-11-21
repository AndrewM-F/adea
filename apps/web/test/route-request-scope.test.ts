import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// `applicationDatabase()` opens one client per request and registers its close with the current
// request scope. Outside a scope nothing closes it, so the client leaks until the driver's idle
// timeout. API routes are not scoped by the Worker entry, so each route that opens the database
// must scope itself (withRequestScope / openRequestScope, or runRequest, which joins or opens one).
const routes = join(import.meta.dir, '../src/start/routes')

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('API routes that open the application database', () => {
  test('run inside a request scope', () => {
    const unscoped = files(routes)
      .filter((path) => readFileSync(path, 'utf8').includes('applicationDatabase()'))
      .filter(
        (path) =>
          !/\b(withRequestScope|openRequestScope|runRequest|runWriteRequest)\(/.test(
            readFileSync(path, 'utf8')
          )
      )
      .map((path) => relative(routes, path))
    expect(unscoped).toEqual([])
  })
})
