import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createRoamWorkspaceTicket,
  roamWorkspaceDevicePolicy,
  ROAM_WORKSPACE_PROVIDER,
  withRoamWorkspaceProvider,
  type RoamWorkspaceProvider,
} from '../shell/src/pi-device/roam-workspace-provider'

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})
const folder = () => {
  const path = mkdtempSync(join(tmpdir(), "roam's workspace-"))
  folders.push(path)
  return path
}
const provider = (ticketPath = '/data/ticket'): RoamWorkspaceProvider => ({
  baseUrl: 'https://127.0.0.1/v1/model-endpoint/',
  ticketPath,
  model: { id: 'adea-standard', name: 'Adea', contextWindow: 1000, maxTokens: 100 },
})
const entryOf = (text: string) => JSON.parse(text).providers[ROAM_WORKSPACE_PROVIDER]

test('adds and removes only its own provider', () => {
  const own = JSON.stringify({ note: 1, providers: { mine: { api: 'x' } } })
  const added = withRoamWorkspaceProvider(own, provider(), 'linux')
  expect(JSON.parse(added)).toMatchObject({ note: 1, providers: { mine: { api: 'x' } } })
  expect(entryOf(added).baseUrl).toBe('https://127.0.0.1/v1/model-endpoint')
  expect(entryOf(added).compat.sendSessionAffinityHeaders).toBe(true)
  expect(JSON.parse(withRoamWorkspaceProvider(added, undefined, 'linux'))).toEqual(JSON.parse(own))
})

test('leaves a file it cannot read alone', () => {
  for (const text of ['{ // mine\n}', '[]', '{"providers":[]}'])
    expect(() => withRoamWorkspaceProvider(text, provider(), 'linux')).toThrow(
      'ROAM_MODELS_FILE_UNREADABLE'
    )
})

test('refuses an address that would send the ticket in the clear', () => {
  for (const baseUrl of ['http://192.0.2.1/v1', 'https://user:pass@127.0.0.1/v1', 'file:///v1'])
    expect(() => withRoamWorkspaceProvider(undefined, { ...provider(), baseUrl }, 'linux')).toThrow(
      'ROAM_WORKSPACE_ENDPOINT_INVALID'
    )
  expect(() => withRoamWorkspaceProvider(undefined, provider(), 'win32')).toThrow(
    'ROAM_WORKSPACE_PLATFORM_UNSUPPORTED'
  )
})

test.skipIf(process.platform === 'win32')('the key command prints the current ticket', () => {
  const path = join(folder(), 'ticket')
  writeFileSync(path, 'ticket-1')
  const { apiKey } = entryOf(withRoamWorkspaceProvider(undefined, provider(path)))
  expect(apiKey).not.toContain('ticket-1')
  expect(execFileSync('/bin/sh', ['-c', apiKey.slice(1)], { encoding: 'utf8' })).toBe('ticket-1')
})

test('the device policy leaves one provider and no added plugins', () => {
  const policy = roamWorkspaceDevicePolicy(provider(), 'linux')
  expect(JSON.parse(policy['pi.json'])).toEqual({
    plugins: { ownFolder: false, allowSources: [] },
    kinds: { 'pi.providers.model-provider': { make: 'listed' } },
  })
  expect(Object.keys(JSON.parse(policy['models.json']).providers)).toEqual([
    ROAM_WORKSPACE_PROVIDER,
  ])
})

test('keeps a private ticket file current and removes it when stopped or run out', async () => {
  const path = join(folder(), 'nested', 'ticket')
  let time = 0
  let answer = async () => ({ ticket: 'one', expiresAt: new Date(60_000).toISOString() })
  const ticket = createRoamWorkspaceTicket({ path, issue: () => answer(), now: () => time })
  expect(await ticket.refresh()).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('one')
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)

  answer = () => Promise.reject(new Error('offline'))
  time = 30_000
  expect(await ticket.refresh()).toBe(true)
  expect(existsSync(path)).toBe(true)
  time = 60_000
  expect(await ticket.refresh()).toBe(false)
  expect(existsSync(path)).toBe(false)

  const late = Promise.withResolvers<{ ticket: string; expiresAt: string }>()
  answer = () => late.promise
  const pending = ticket.refresh()
  ticket.stop()
  late.resolve({ ticket: 'late', expiresAt: new Date(120_000).toISOString() })
  expect(await pending).toBe(false)
  expect(existsSync(path)).toBe(false)
})
