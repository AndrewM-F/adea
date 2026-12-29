// Where `adea serve` keeps its Dev Runtime's state: ready for the follow-ups and attachments that
// are sealed under the device key, which on a desktop the app itself makes (adea#407).
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { headlessPlace } from '../shell/src/cli/headless-place'
import { createFollowUpStorage } from '../shell/src/dev-runtime/harness/follow-up-storage'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('a new headless machine can keep queued follow-ups, under one key across starts', () => {
  const serveDataDir = mkdtempSync(join(tmpdir(), 'adea-headless-place-'))
  dirs.push(serveDataDir)
  const place = () => headlessPlace({ serveDataDir, cloudOrigin: 'https://octy.test' })
  const { dataDir, identity } = place()
  const file = join(dataDir, 'desktop-state', 'device.key')
  const key = readFileSync(file)
  expect(key.byteLength).toBe(32)
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  const storage = createFollowUpStorage({ dataDir, scope: identity.currentScope() })
  const queue = { schemaVersion: 1, runtimeSessionId: 'session-1', generation: 1, items: [] }
  storage.save('session-1', 1, queue)
  expect(storage.load('session-1')).toEqual(queue)
  place()
  expect(readFileSync(file)).toEqual(key)
})
