import assert from 'node:assert/strict'
import test from 'node:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { verifySimHostExport } from './verify-sim-host-export.mjs'

const fixtureDirectory = resolve('packages/db/tests/fixtures/sim-procedural')

async function scratchFixture() {
  const directory = await mkdtemp(resolve(tmpdir(), 'sim-export-preflight-'))
  await cp(resolve(fixtureDirectory, 'engine.txt'), resolve(directory, 'engine.js'))
  await cp(resolve(fixtureDirectory, 'engine.json'), resolve(directory, 'engine.json'))
  await cp(resolve(fixtureDirectory, 'provenance.json'), resolve(directory, 'provenance.json'))
  return directory
}

test('accepts only the three exact pinned Adea-owned fixture files under 1 MiB', async () => {
  const directory = await scratchFixture()
  try {
    assert.deepEqual(await verifySimHostExport(directory), { objectCount: 3, totalBytes: 1804 })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects changed bytes and an extra object', async () => {
  const directory = await scratchFixture()
  try {
    await writeFile(resolve(directory, 'engine.js'), 'not the pinned fixture')
    await assert.rejects(verifySimHostExport(directory), /does not match the pinned/)
    await writeFile(resolve(directory, 'extra.bin'), 'unexpected')
    await assert.rejects(verifySimHostExport(directory), /exactly engine\.js/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
