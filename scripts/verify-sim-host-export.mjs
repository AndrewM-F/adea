import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_BYTES = 1024 * 1024
const EXPECTED = new Map([
  [
    'engine.js',
    { bytes: 1168, sha256: 'd55de9fe5d281a9043e939486e84c2aca10a3f4ffd292d949013fe3a770f5917' },
  ],
  [
    'engine.json',
    { bytes: 64, sha256: '7ebfe67f14bcead2aa52492b5429d8344cfe1ca2d4440769c44d24bd6d99bbb4' },
  ],
  [
    'provenance.json',
    { bytes: 572, sha256: 'c9a16349ae17d031fe6a658e314b6602ed5bfee9fefc703985564fdca5545720' },
  ],
])

export async function verifySimHostExport(directory) {
  const root = resolve(directory)
  const names = (await readdir(root)).toSorted()
  const expectedNames = [...EXPECTED.keys()].toSorted()
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
    throw new Error(
      'The downloaded Sim fixture must contain exactly engine.js, engine.json, and provenance.json'
    )
  }

  let totalBytes = 0
  for (const [name, expected] of EXPECTED) {
    const path = resolve(root, name)
    if ((await stat(path)).isFile() !== true)
      throw new Error(`Fixture object ${name} is not a regular file`)
    const bytes = await readFile(path)
    totalBytes += bytes.byteLength
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (bytes.byteLength !== expected.bytes || sha256 !== expected.sha256) {
      throw new Error(`Fixture object ${name} does not match the pinned Adea-owned fixture`)
    }
  }
  if (totalBytes > MAX_BYTES) throw new Error('The Sim fixture export exceeds 1 MiB')
  return { objectCount: EXPECTED.size, totalBytes }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifySimHostExport(process.argv[2] ?? '')
  console.log(
    `Verified ${result.objectCount} pinned fixture objects (${result.totalBytes} bytes total).`
  )
}
