import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

// adea#287 A1: the real client build carries no Effect runtime. `vite build` writes the client module
// graph to dist/.checks/client-modules.json and the chunks to dist/client. Both are checked here, so
// the claim is about the build's output, not about source imports. The test runs after a build
// (`bun run build` in apps/web); without a build it is skipped and the report says so.
const dist = join(import.meta.dir, '../dist')
const modulesPath = join(dist, '.checks/client-modules.json')

function jsFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return jsFiles(path)
    return name.endsWith('.js') ? [path] : []
  })
}

describe.skipIf(!existsSync(modulesPath))('real client build output', () => {
  test('no Effect module and no server module is in the client module graph', () => {
    const modules = JSON.parse(readFileSync(modulesPath, 'utf8')) as string[]
    const effect = modules.filter((id) => /\/node_modules\/(?:effect|@effect\/[^/]+)\//.test(id))
    const server = modules.filter((id) => /\/apps\/web\/src\/server\//.test(id))
    expect({ effect, server }).toEqual({ effect: [], server: [] })
  })

  test('the emitted client chunks name no @effect package and no Effect runtime module', () => {
    const offenders = jsFiles(join(dist, 'client')).filter((file) => {
      const text = readFileSync(file, 'utf8')
      return /@effect\/|node_modules\/effect\//.test(text)
    })
    expect(offenders.map((file) => file.slice(dist.length))).toEqual([])
  })
})
