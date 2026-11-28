import { expect, test } from 'bun:test'
import { createSimPrivateAssetReader } from '../src/server/sim-private-assets'
import { createSimPrefixedBucket } from '../src/server/sim-r2-prefix'
import { createSimR2AssetStore, type SimR2Bucket } from '../src/server/sim-r2-store'

test('prefix wrapper confines reads and leaves withholding in the private reader', async () => {
  const keys: string[] = []
  const bucket: SimR2Bucket = {
    async get(key) {
      keys.push(key)
      return { body: new Response('fixture').body }
    },
  }
  const scoped = createSimPrefixedBucket(bucket, 'rehearsal/run-123')
  const reader = createSimPrivateAssetReader({
    location: 'fixture',
    read: createSimR2AssetStore({ location: 'fixture', bucket: scoped }),
  })
  expect(await reader('engine.js')).not.toBeNull()
  for (const key of ['models/backgrounds/a.jpg', '../engine.js', '%252e%252e/engine.js', 'a//b']) {
    expect(await reader(key)).toBeNull()
  }
  expect(await scoped.get('../engine.js')).toBeNull()
  expect(await scoped.get('%252e%252e/engine.js')).toBeNull()
  expect(keys).toEqual(['rehearsal/run-123/engine.js'])
})

test('invalid or ambiguous prefixes fail closed', () => {
  const bucket: SimR2Bucket = {
    async get() {
      throw new Error('must not read')
    },
  }
  for (const prefix of ['', '/', '../other', 'a//b', 'a/../b', 'a%2fb', 'a\\b', 'a/']) {
    expect(() => createSimPrefixedBucket(bucket, prefix)).toThrow()
  }
})
