// Full access and running sidecars end when they should: with the app they were given to, and with
// Adea.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { VaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createAppPackagesHost } from '../shell/src/app-packages/host'
import type { AppPermissionGrant } from '../shell/src/app-packages/manifest'
import { packTarGz } from '../shell/src/app-packages/pack'

const ID = 'example.probe'
const vault = {
  get: () => null,
  set: () => undefined,
  delete: () => undefined,
} as unknown as VaultKeyStore

/** The probe app's archive, and the catalog entry that names it. */
function probePackage(
  version = '1.0.0',
  side = 'process.exit(0)',
  permissions: readonly AppPermissionGrant[] = []
) {
  const manifest = {
    schema: 'adea.app/v1',
    id: ID,
    version,
    name: 'Probe',
    publisher: 'Example',
    description: 'A probe',
    kind: 'module',
    sdk: 1,
    module: { entry: 'app/main.js' },
    sidecar: { command: ['side.js'], runtime: 'bun', scope: 'app' },
    permissions,
    minAdea: '0.1.0',
  }
  const files = Object.entries({
    'adea-app.json': JSON.stringify(manifest),
    'app/main.js': 'export default {}',
    'side.js': side,
  }).map(([path, text]) => ({ path, data: Buffer.from(text), executable: false }))
  const archive = packTarGz(files)
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  const { id, name, publisher, description, kind, minAdea } = manifest
  return {
    archive,
    entry: {
      id,
      version,
      name,
      publisher,
      description,
      kind,
      permissions,
      minAdea,
      url: `probe-${version}.tar.gz`,
      sha256: sha256(archive),
      bytes: archive.length,
      unpackedBytes: files.reduce((sum, file) => sum + file.data.length, 0),
      manifestSha256: sha256(files[0]!.data),
    },
  }
}

const served = (data: Buffer) => () => new Response(new Uint8Array(data))

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function probeHost(
  answers: Readonly<Record<string, () => Response>>,
  overrides: Partial<Parameters<typeof createAppPackagesHost>[0]> = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'adea-access-'))
  const host = createAppPackagesHost({
    root,
    releaseBase: 'https://releases.example',
    adeaVersion: '99.0.0',
    builtInSources: [],
    policyPath: null,
    sidecarSandbox: null,
    vault,
    fetch: (async (url: string | URL | Request) =>
      answers[String(url)]?.() ?? new Response(null, { status: 404 })) as typeof fetch,
    ...overrides,
  })
  cleanups.push(
    () => rmSync(root, { recursive: true, force: true }),
    () => host.terminateOnExit()
  )
  const installLink = async (url: string) => {
    const result = await host.addLink(url)
    if (result.kind !== 'package') throw new Error('not a package')
    await host.installStaged(result.preview.token, result.preview.app.permissions)
  }
  const fullAccess = () => host.state().apps.find((app) => app.id === ID)?.fullAccess
  return { host, installLink, fullAccess }
}

describe('Full access', () => {
  const archive = served(probePackage().archive)

  test('stays with the next build from the same repository, not with a package from another', async () => {
    const { host, installLink, fullAccess } = probeHost({
      'https://github.com/one/probe/releases/download/v1/probe.tar.gz': archive,
      'https://github.com/one/probe/releases/download/v2/probe.tar.gz': archive,
      'https://github.com/two/probe/releases/download/v1/probe.tar.gz': archive,
    })
    await installLink('https://github.com/one/probe/releases/download/v1/probe.tar.gz')
    host.setFullAccess(ID, true)
    await installLink('https://github.com/one/probe/releases/download/v2/probe.tar.gz')
    expect(fullAccess()).toBe(true)
    await installLink('https://github.com/two/probe/releases/download/v1/probe.tar.gz')
    expect(fullAccess()).toBe(false)
  })

  test('leaves the app its frames until the window loads apps again, which it is told to', async () => {
    const changed: unknown[] = []
    const { host, installLink } = probeHost(
      { 'https://one.example/probe.tar.gz': archive },
      { publish: (_event, detail) => void changed.push(detail) }
    )
    await installLink('https://one.example/probe.tar.gz')
    const address = (await host.loadable())[0]!.frame!
    changed.length = 0
    host.setFullAccess(ID, true)
    expect(changed).toEqual([{ ids: [ID] }])
    const frame = host.serve(address, 'http://127.0.0.1:4000')
    expect(frame.status).toBe(200)
    expect((await host.loadable())[0]?.runtime).toBe('page')
  })

  test('ends when the catalog withdraws the app, and a later install starts without it', async () => {
    const [old, next] = [probePackage('1.0.0'), probePackage('1.0.1')]
    let catalog = {}
    const { host, fullAccess } = probeHost({
      'https://team.example/catalog.json': () => Response.json(catalog),
      'https://team.example/probe-1.0.0.tar.gz': served(old.archive),
      'https://team.example/probe-1.0.1.tar.gz': served(next.archive),
    })
    const publish = (sequence: number, apps: unknown[], revoked: unknown[]) => {
      catalog = { schema: 'adea.app-catalog/v1', source: 'team', sequence, apps, revoked }
      catalog = { ...catalog, issuedAt: '2026-12-11T00:00:00Z' }
    }
    const catalogUrl = 'https://team.example/catalog.json'
    host.addSource({ id: 'team', name: 'Team', kind: 'private', catalogUrl }, null)
    publish(1, [old.entry], [])
    await host.install({ source: 'team', id: ID, grants: [] })
    host.setFullAccess(ID, true)
    publish(2, [next.entry], [{ id: ID, version: '1.0.0', reason: 'unsafe' }])
    await host.refresh()
    expect(host.state().apps.find((app) => app.id === ID)?.installed).toBeUndefined()
    expect(host.state().revoked).toEqual([{ id: ID, name: 'Probe', reason: 'unsafe' }])
    // Once the App Library said so, it is not news on the next visit.
    expect(host.removalsSeen().revoked).toEqual([
      { id: ID, name: 'Probe', reason: 'unsafe', seen: true },
    ])
    await host.install({ source: 'team', id: ID, grants: [] })
    expect(fullAccess()).toBe(false)
  })
})

test('a sidecar keeps where a granted tool is set up, and no token or other tool', async () => {
  const seen: Record<string, string>[] = []
  const { host, installLink } = probeHost(
    {
      'https://one.example/probe.tar.gz': served(
        probePackage('1.0.0', '', ['config:kube', 'socket:docker']).archive
      ),
    },
    {
      env: {
        PATH: '/bin',
        KUBECONFIG: '/work/kube.yml',
        DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
        AWS_PROFILE: 'work',
        GITHUB_TOKEN: 'secret',
      },
      spawn: (_argv, options) => {
        seen.push(options.env)
        return {
          process: { stop: () => undefined, exited: new Promise(() => undefined) },
          firstLine: Promise.resolve('{}'),
        }
      },
    }
  )
  await installLink('https://one.example/probe.tar.gz')
  await host.startSidecar(ID)
  expect(seen[0]).toMatchObject({
    KUBECONFIG: '/work/kube.yml',
    DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
  })
  expect(seen[0]).not.toHaveProperty('AWS_PROFILE')
  expect(seen[0]).not.toHaveProperty('GITHUB_TOKEN')
})
