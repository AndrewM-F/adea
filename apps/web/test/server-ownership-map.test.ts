import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Every file under apps/web/src/server has one owner in ownership.json: the Effect core, a boundary
// route helper, an Effect helper, legacy non-Effect code, test-only code, or build-only code.
const web = fileURLToPath(new URL('..', import.meta.url))
const serverRoot = join(web, 'src/server')
const mapPath = join(serverRoot, 'ownership.json')

const OWNERS = [
  'effect-core',
  'boundary-route-helper',
  'effect-helper',
  'promise-legacy',
  'test-only',
  'build-only',
] as const

const EFFECT_OWNERS = new Set<string>(['effect-core', 'effect-helper'])
const EFFECT_IMPORT = /from\s+['"](?:effect|@effect\/[^'"]+|effect\/[^'"]+)['"]/

async function serverFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return serverFiles(path)
      return /\.(?:d\.ts|[cm]?[jt]sx?)$/.test(entry.name) ? [relative(serverRoot, path)] : []
    })
  )
  return files.flat().toSorted()
}

const map = JSON.parse(await readFile(mapPath, 'utf8')) as Record<string, string>
const files = await serverFiles(serverRoot)

describe('server ownership map', () => {
  test('every server file has an owner', () => {
    expect(files.filter((file) => !(file in map))).toEqual([])
  })

  test('the map lists only server files that exist', () => {
    expect(Object.keys(map).filter((file) => !files.includes(file))).toEqual([])
  })

  test('every owner is one of the declared categories', () => {
    for (const owner of Object.values(map))
      expect(OWNERS).toContain(owner as (typeof OWNERS)[number])
  })

  test('effect-core and effect-helper files import from effect', async () => {
    for (const [file, owner] of Object.entries(map)) {
      if (!EFFECT_OWNERS.has(owner)) continue
      const source = await readFile(join(serverRoot, file), 'utf8')
      expect({ file, importsEffect: EFFECT_IMPORT.test(source) }).toEqual({
        file,
        importsEffect: true,
      })
    }
  })

  test('the map is sorted by path', () => {
    const keys = Object.keys(map)
    expect(keys).toEqual(keys.toSorted())
  })
})
