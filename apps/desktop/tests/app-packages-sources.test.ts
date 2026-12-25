// How the App Library finds apps: pasted catalogs and packages, personal app folders, and what the
// owner's trust in one of them covers.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CatalogBody, CatalogEntry } from '../shell/src/app-packages/catalog'
import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { packTarGz } from '../shell/src/app-packages/pack'
import {
  PERSONAL_APPS_GUIDE,
  personalAppFolders,
  watchPersonalApps,
} from '../shell/src/app-packages/personal-apps'

const folders: string[] = []
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'app-sources-'))
  folders.push(path)
  return path
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

function manifest(id: string, extra: Record<string, unknown> = {}) {
  return {
    schema: 'adea.app/v1',
    id,
    version: '1.0.0',
    name: id,
    publisher: 'Example',
    description: 'An app',
    kind: 'module',
    sdk: 1,
    module: { entry: 'main.js' },
    permissions: [],
    minAdea: '0.1.0',
    ...extra,
  }
}

function packed(id: string): Readonly<{ archive: Buffer; entry: CatalogEntry }> {
  const json = Buffer.from(JSON.stringify(manifest(id)))
  const archive = packTarGz([
    { path: 'adea-app.json', data: json },
    { path: 'main.js', data: Buffer.from('export default {}') },
  ])
  return {
    archive,
    entry: {
      id,
      version: '1.0.0',
      name: id,
      publisher: 'Example',
      description: 'An app',
      kind: 'module',
      permissions: [],
      minAdea: '0.1.0',
      url: `${id}.tar.gz`,
      sha256: sha256(archive),
      bytes: archive.length,
      unpackedBytes: 1_000_000,
      manifestSha256: sha256(json),
    },
  }
}

const catalog = (apps: readonly CatalogEntry[], extra: Partial<CatalogBody> = {}): CatalogBody => ({
  schema: 'adea.app-catalog/v1',
  source: 'team-apps',
  sequence: 1,
  issuedAt: '2026-12-11T00:00:00Z',
  apps,
  revoked: [],
  ...extra,
})

type HostOptions = Parameters<typeof createAppPackagesHost>[0]

function open(
  answer: (url: string) => Response | Promise<Response>,
  options: Partial<HostOptions> = {}
) {
  const secrets = new Map<string, Buffer>()
  return createAppPackagesHost({
    root: folder(),
    releaseBase: 'https://releases.example/',
    vault: {
      get: (service: string, name: string) => secrets.get(`${service}/${name}`),
      set: (service: string, name: string, value: Buffer) =>
        void secrets.set(`${service}/${name}`, value),
      delete: (service: string, name: string) => void secrets.delete(`${service}/${name}`),
    } as unknown as HostOptions['vault'],
    adeaVersion: '0.160.0',
    builtInSources: [],
    policyPath: null,
    sidecarSandbox: null,
    fetch: (async (url: URL) => answer(String(url))) as unknown as typeof fetch,
    ...options,
  })
}

const LINK = 'https://apps.example.dev/catalog.json'

describe('a pasted catalog link', () => {
  test('lists its apps whatever the catalog calls its source, and they install', async () => {
    const app = packed('dev.example.notes')
    const host = open((url) =>
      url === LINK ? Response.json(catalog([app.entry])) : new Response(new Uint8Array(app.archive))
    )
    const added = await host.addLink(LINK)
    if (added.kind !== 'source') throw new Error('not a catalog')
    const { sources, apps } = added.state
    expect(sources.map((source) => source.status)).toEqual(['ready'])
    expect(apps.map((item) => [item.id, item.verified])).toEqual([['dev.example.notes', false]])
    const installed = await host.install({ source: apps[0]!.source, id: apps[0]!.id, grants: [] })
    expect(installed.apps[0]!.installed?.version).toBe('1.0.0')
  })

  test('one that gives no catalog is refused and not kept', async () => {
    const answers: readonly (readonly [() => Response, string])[] = [
      [() => new Response('gone', { status: 404 }), 'unreachable'],
      [() => new Response('<!doctype html>'), 'unreachable'],
      [() => Response.json({ name: 'package' }), 'catalog_unreadable'],
      [() => new Response(null, { status: 403 }), 'forbidden'],
    ]
    for (const [answer, code] of answers) {
      const host = open(answer)
      const failed = await host.addLink(LINK).then(
        () => undefined,
        (error: Error) => error.message
      )
      expect(failed).toBe(code)
      expect(host.state().sources).toEqual([])
    }
  })

  test('adding it again while it is down says so and keeps the catalog', async () => {
    let up = true
    const host = open(() =>
      up
        ? Response.json(catalog([packed('dev.example.notes').entry]))
        : new Response(null, { status: 500 })
    )
    await host.addLink(LINK)
    up = false
    await expect(host.addLink(LINK)).rejects.toThrow('unreachable')
    expect(host.state().sources).toHaveLength(1)
    expect(host.state().apps.map((app) => app.id)).toEqual(['dev.example.notes'])
  })

  test('the link of a source ADEA already has reads that source and adds none', async () => {
    const app = packed('dev.example.notes')
    const host = open(() => Response.json(catalog([app.entry], { source: 'third-party' })), {
      builtInSources: [
        { id: 'third-party', name: 'Third-party', kind: 'third-party', catalogUrl: LINK, keys: [] },
      ],
    })
    const added = await host.addLink(LINK)
    expect(added.kind === 'source' && added.state.sources.map((source) => source.id)).toEqual([
      'third-party',
    ])
  })
})

test('opening the App Library waits for a source too slow for the check before apps load', async () => {
  const app = packed('dev.example.notes')
  const root = folder()
  let answer = () => Promise.resolve(Response.json(catalog([app.entry])))
  let now = Date.parse('2026-12-12T00:00:00Z')
  const host = open(
    (url) => (url === LINK ? answer() : new Response(new Uint8Array(app.archive))),
    { root, now: () => now }
  )
  await host.addLink(LINK)
  const { id, source } = host.state().apps[0]!
  await host.install({ source, id, grants: [] })

  now += 48 * 60 * 60 * 1000
  const first = Promise.withResolvers<Response>()
  const reads = [first.promise, Promise.resolve(Response.json(catalog([app.entry])))]
  answer = () => reads.shift()!
  const loading = host.loadable()
  const opened = host.refresh()
  first.reject(new Error('timed out'))
  await loading
  expect((await opened).sources[0]!.status).toBe('ready')
})

test("the install dialog of a link app's next build knows it keeps Full access", async () => {
  const { archive } = packed('dev.example.notes')
  const host = open(() => new Response(new Uint8Array(archive)))
  const runtimeFrom = async (link: string) => {
    const added = await host.addLink(link)
    if (added.kind !== 'package') throw new Error('not a package')
    return added.preview
  }
  const first = await runtimeFrom(
    'https://github.com/first/notes/releases/download/v1/notes.tar.gz'
  )
  await host.installStaged(first.token, [])
  host.setFullAccess('dev.example.notes', true)
  expect(
    (await runtimeFrom('https://github.com/first/notes/releases/download/v2/notes.tar.gz')).app
      .runtime
  ).toBe('page')
  expect(
    (await runtimeFrom('https://github.com/other/notes/releases/download/v1/notes.tar.gz')).app
      .runtime
  ).toBe('frame')
})

describe('trusting a link', () => {
  const trusts = async (first: string, next: string) => {
    const host = open((url) => {
      const id = url.includes('second') ? 'dev.second.app' : 'dev.first.app'
      return new Response(new Uint8Array(packed(id).archive))
    })
    const added = await host.addLink(first)
    if (added.kind !== 'package') throw new Error('not a package')
    expect(added.preview.app.publisherTrusted).toBe(false)
    await host.installStaged(added.preview.token, [])
    const other = await host.addLink(next)
    return other.kind === 'package' && other.preview.app.publisherTrusted
  }

  test('on GitHub or GitLab covers that project, not everyone on the site', async () => {
    const hub = 'https://github.com'
    const lab = 'https://gitlab.com'
    expect(
      await trusts(
        `${hub}/ann/notes/releases/download/v1/a.tar.gz`,
        `${hub}/eve/second/releases/download/v1/b.tar.gz`
      )
    ).toBe(false)
    expect(
      await trusts(
        `${lab}/ann/tools/notes/-/releases/v1/downloads/a.tar.gz`,
        `${lab}/ann/tools/second/-/releases/v1/downloads/b.tar.gz`
      )
    ).toBe(false)
    expect(
      await trusts(
        `${hub}/ann/notes/releases/download/v1/a.tar.gz`,
        `${hub}/Ann/Notes/releases/download/v2/second.tar.gz`
      )
    ).toBe(true)
  })

  test('on any other site covers the site', async () => {
    expect(await trusts('https://ann.example/a.tar.gz', 'https://ann.example/second.tar.gz')).toBe(
      true
    )
  })
})

describe('personal apps', () => {
  function writeApp(root: string, name: string, id: string, extra: Record<string, unknown> = {}) {
    mkdirSync(join(root, name), { recursive: true })
    writeFileSync(join(root, name, 'adea-app.json'), JSON.stringify(manifest(id, extra)))
    writeFileSync(join(root, name, 'main.js'), 'export default {}')
  }
  const offline = () => new Response(null, { status: 503 })
  const loaded = async (host: ReturnType<typeof open>) =>
    (await host.loadable()).map((app) => app.id)

  test('a renamed folder keeps its app', async () => {
    const personalRoot = folder()
    writeApp(personalRoot, 'untitled', 'me.example.notes')
    const host = open(offline, { personalRoot })
    expect(await loaded(host)).toEqual(['me.example.notes'])
    renameSync(join(personalRoot, 'untitled'), join(personalRoot, 'notes'))
    expect(await loaded(host)).toEqual(['me.example.notes'])
  })

  test('a copy of an app takes over when the first folder goes', async () => {
    const personalRoot = folder()
    writeApp(personalRoot, 'first', 'me.example.notes')
    writeApp(personalRoot, 'second', 'me.example.notes', { version: '2.0.0' })
    const host = open(offline, { personalRoot })
    expect((await host.loadable()).map((app) => app.version)).toEqual(['1.0.0'])
    rmSync(join(personalRoot, 'first'), { recursive: true })
    expect((await host.loadable()).map((app) => app.version)).toEqual(['2.0.0'])
  })

  test('a new id in the manifest replaces the app', async () => {
    const personalRoot = folder()
    writeApp(personalRoot, 'notes', 'me.example.draft')
    const host = open(offline, { personalRoot })
    expect(await loaded(host)).toEqual(['me.example.draft'])
    writeApp(personalRoot, 'notes', 'me.example.notes')
    expect(await loaded(host)).toEqual(['me.example.notes'])
  })

  test('one the owner uninstalled stays away after a restart, until its files change', async () => {
    const personalRoot = folder()
    const root = folder()
    writeApp(personalRoot, 'notes', 'me.example.notes')
    const host = open(offline, { personalRoot, root })
    expect(await loaded(host)).toEqual(['me.example.notes'])
    host.uninstall('me.example.notes', true)
    expect(await loaded(host)).toEqual([])
    const restarted = open(offline, { personalRoot, root })
    expect(await loaded(restarted)).toEqual([])
    writeApp(personalRoot, 'notes', 'me.example.notes', { version: '1.0.1' })
    expect(await loaded(restarted)).toEqual(['me.example.notes'])
  })

  test('the folder is watched again after it was deleted and made anew', async () => {
    const personalRoot = join(folder(), 'apps')
    mkdirSync(personalRoot)
    const attached = Promise.withResolvers<void>()
    const gone = Promise.withResolvers<void>()
    const seen = Promise.withResolvers<void>()
    const stop = watchPersonalApps(
      personalRoot,
      () => {
        attached.resolve()
        if (!existsSync(personalRoot)) gone.resolve()
        if (personalAppFolders(personalRoot).length > 0) seen.resolve()
      },
      { debounceMs: 1, pollMs: 10 }
    )
    await attached.promise
    rmSync(personalRoot, { recursive: true })
    await gone.promise
    writeApp(personalRoot, 'notes', 'me.example.notes')
    await seen.promise
    stop()
  })

  test('a sidecar written as the guide says installs', async () => {
    const command = /`sidecar` \(optional\): `(?<json>\{[^`]*\})`/.exec(
      PERSONAL_APPS_GUIDE.replaceAll('\\`', '`')
    )?.groups?.json
    const personalRoot = folder()
    const root = join(personalRoot, 'notes')
    mkdirSync(join(root, 'dist', 'app'), { recursive: true })
    writeFileSync(join(root, 'dist', 'app', 'main.js'), 'export default {}')
    writeFileSync(join(root, 'dist', 'sidecar.js'), 'console.log("{}")')
    writeFileSync(
      join(root, 'adea-app.json'),
      JSON.stringify(
        manifest('me.example.notes', {
          module: { entry: 'app/main.js' },
          sidecar: JSON.parse(command!) as unknown,
        })
      )
    )
    expect(await loaded(open(offline, { personalRoot }))).toEqual(['me.example.notes'])
  })
})
