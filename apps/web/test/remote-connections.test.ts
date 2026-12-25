import { afterEach, expect, spyOn, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { WorkspacePlugin } from '@adea-ai/workspace-ui/platform'

import { signInName } from '../src/lib/remote-account'
import { remoteClient } from '../src/lib/remote-client'
import {
  loadLinkedAgents,
  loadRemoteWorkspaces,
  pluginsIn,
  pluginView,
  unlinkAgent,
} from '../src/lib/remote-connections'
import { appDiagnostics } from '../src/lib/remote-diagnostics'
import { RemoteSignedOutError } from '../src/lib/remote-machines'

const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

const plugin = (name: string, extra: Partial<WorkspacePlugin> = {}) =>
  ({
    id: name,
    name,
    publisher: 'Acme',
    description: '',
    kind: 'skill',
    surfaces: [],
    installed: false,
    installationStatus: 'available',
    ...extra,
  }) as unknown as WorkspacePlugin

test('each view of the plugins holds its own, added ones first', () => {
  const all = [
    plugin('Notes'),
    plugin('Linear', { kind: 'connector', surfaces: ['mcp'] as never, installed: true }),
    plugin('Slack', { kind: 'connector', installationStatus: 'pending-authorization' }),
    plugin('Files', { surfaces: ['mcp'] as never }),
    // Nobody can add it, so no view or search shows it.
    plugin('Blocked', { surfaces: ['mcp'] as never, installationStatus: 'unavailable' }),
  ]
  const names = (view: Parameters<typeof pluginsIn>[1], query = '') =>
    pluginsIn(all, view, query).map((entry) => entry.name)
  expect(names('all')).toEqual(['Linear', 'Slack', 'Notes', 'Files'])
  expect(names('added')).toEqual(['Linear', 'Slack'])
  expect(names('mcp')).toEqual(['Linear', 'Files'])
  expect(names('services')).toEqual(['Linear', 'Slack'])
  expect(names('all', 'acme')).toHaveLength(4)
  expect(names('all', ' NOTE ')).toEqual(['Notes'])
  expect(pluginView('mcp')).toBe('mcp')
  expect(pluginView('<script>')).toBe('all')
})

test('lists linked agents without ended ones and ends a link by its id', async () => {
  const paths: [string, string | undefined][] = []
  const relay = spyOn(remoteClient(), 'relayJson').mockImplementation((async (
    path: string,
    init: RequestInit
  ) => {
    paths.push([path, init.method])
    return {
      connections: [
        { id: 'a', state: 'ready' },
        { id: 'b', state: 'revoked' },
      ],
    }
  }) as never)
  restores.push(() => relay.mockRestore())
  expect((await loadLinkedAgents()).map((agent) => agent.id)).toEqual(['a'])
  await unlinkAgent('a/b')
  expect(paths).toEqual([
    ['/v1/account/external-agents', undefined],
    ['/v1/account/external-agents/a%2Fb', 'DELETE'],
  ])
})

test('an ended session asks for sign-in instead of reading as empty', async () => {
  const list = spyOn(remoteClient(), 'listWorkspaces').mockImplementation(async () => {
    throw new ApiClientError('unauthorized', 401, 'unauthorized')
  })
  restores.push(() => list.mockRestore())
  await expect(loadRemoteWorkspaces()).rejects.toBeInstanceOf(RemoteSignedOutError)
})

test('names a signed-in browser as a person would', () => {
  expect(
    signInName('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) Version/26.0 Mobile/15E148 Safari/604.1')
  ).toEqual({ label: 'Safari on iPhone', mobile: true })
  expect(
    signInName(
      'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0'
    )
  ).toEqual({ label: 'Edge on Windows', mobile: false })
  expect(
    signInName('Mozilla/5.0 (Linux; Android 16) Chrome/140 OctyShell/1 (production)').label
  ).toBe('Octy on Android')
  expect(signInName().label).toBe('Unknown browser')
})

test('the app’s diagnostics leave out what is not known', () => {
  const report = appDiagnostics({
    version: '1.2.3',
    standalone: true,
    online: false,
    userAgent: 'UA',
    language: 'en',
    viewport: '390 × 844',
    notifications: 'default',
    machines: { online: 1, total: 2 },
  })
  expect(report.split('\n')).toEqual([
    'Octy: 1.2.3',
    'App: browser',
    'Installed: true',
    'Online: false',
    'Browser: UA',
    'Language: en',
    'Window: 390 × 844',
    'Notifications: default',
    'Machines: 1 online of 2',
  ])
})
