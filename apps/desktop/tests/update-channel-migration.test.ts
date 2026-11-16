import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUpdateChannelStore } from '@adea-ai/app-framework/update-channel-store'

import { migrateRetiredUpdateChannel } from '../shell/src/update-channel-migration'

function withStateDirectory(body: (directory: string, file: string) => void | Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'adea-update-channel-')))
  return Promise.resolve(body(directory, join(directory, 'update-channel.json'))).finally(() =>
    rmSync(directory, { recursive: true, force: true })
  )
}

test('a stored dev channel moves to pre-release (Daily), which the framework store reads', () =>
  withStateDirectory(async (directory, file) => {
    writeFileSync(file, JSON.stringify({ channel: 'dev' }), { mode: 0o600 })
    expect(migrateRetiredUpdateChannel(directory)).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ channel: 'pre-release' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(await createUpdateChannelStore(directory).read()).toBe('pre-release')
    // Running again changes nothing.
    expect(migrateRetiredUpdateChannel(directory)).toBe(false)
  }))

test('every other stored channel, a missing file and an unreadable file are left alone', () =>
  withStateDirectory((directory, file) => {
    expect(migrateRetiredUpdateChannel(directory)).toBe(false)
    for (const content of [
      JSON.stringify({ channel: 'stable' }),
      JSON.stringify({ channel: 'pre-release' }),
      JSON.stringify({ channel: 'dev', extra: true }),
      'not json',
    ]) {
      writeFileSync(file, content)
      expect(migrateRetiredUpdateChannel(directory)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(content)
    }
  }))
