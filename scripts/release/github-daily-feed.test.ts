import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'bun:test'
import {
  advanceGithubDaily,
  ledgerDocument,
  publicFeed,
  r2Store,
  releaseDocument,
  reviewedPiPin,
  type PublicRead,
  type ReadPublic,
  type ReleaseStore,
} from './github-daily-feed.ts'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const descriptor = '{"signed":"daily"}'
const tag = 'v0.160.0'
const source = 'a'.repeat(40)
const archive = { name: `Adea-${tag}-linux-x64.tar.zst`, size: 1234, sha256: 'b'.repeat(64) }
const pin = reviewedPiPin()
const assets = [
  { name: 'pi-host-pin.json', size: pin.length, sha256: sha(pin.toString()) },
  archive,
  { name: 'daily-linux-x64.json', size: descriptor.length, sha256: sha(descriptor) },
  { name: `Adea-${tag}-linux-x64.AppImage`, size: 99, sha256: 'c'.repeat(64) },
]
const at = '2026-12-15T08:40:00.000Z'

interface MemoryStore extends ReleaseStore {
  objects: Record<string, string>
  writes: string[]
  types: Record<string, string | undefined>
}

function memoryStore(objects: Record<string, string> = {}): MemoryStore {
  const writes: string[] = []
  const types: Record<string, string | undefined> = {}
  return {
    objects,
    writes,
    types,
    async read(key) {
      return Object.hasOwn(objects, key) ? objects[key] : null
    },
    async write(key, text, type) {
      types[key] = type
      writes.push(key)
      objects[key] = text
    },
  }
}

// A public feed that serves what the store holds, as the site does after deployment.
function publicFrom(store: MemoryStore, { stale = false } = {}): ReadPublic & { reads: string[] } {
  const reads: string[] = []
  const read = async (path: string, headers: Record<string, string> = {}): Promise<PublicRead> => {
    reads.push(path)
    if (path.endsWith('/release.json')) {
      const text = store.objects[path]
      return text && !stale
        ? { status: 200, headers: new Headers(), bytes: new TextEncoder().encode(text) }
        : { status: 404, headers: new Headers(), bytes: new Uint8Array() }
    }
    if (stale) return { status: 404, headers: new Headers(), bytes: new Uint8Array() }
    if (path.endsWith('/pi-host-pin.json'))
      return { status: 200, headers: new Headers(), bytes: pin }
    if (path.endsWith('daily-linux-x64.json'))
      return { status: 200, headers: new Headers(), bytes: new TextEncoder().encode(descriptor) }
    if (path.endsWith('.tar.zst') && headers.range === 'bytes=0-0')
      return {
        status: 206,
        headers: new Headers({ 'content-range': `bytes 0-0/${archive.size}` }),
        bytes: new Uint8Array(1),
      }
    return { status: 404, headers: new Headers(), bytes: new Uint8Array() }
  }
  read.reads = reads
  return read
}

const run = (
  store: MemoryStore,
  readPublic: ReadPublic,
  extra: Partial<Parameters<typeof advanceGithubDaily>[0]> = {}
) =>
  advanceGithubDaily({
    app: 'adea',
    tag,
    sourceSha: source,
    publishedAt: at,
    assets,
    store,
    readPublic,
    log: () => {},
    attempts: 2,
    wait: async () => {},
    ...extra,
  })

test('writes release.json and the ledger, verifies them publicly, and moves Daily last', async () => {
  const store = memoryStore({
    'adea/channels/daily.json': releaseDocument({ tag: 'v0.144.1', publishedAt: at, assets }),
  })
  const readPublic = publicFrom(store)
  assert.deepEqual(await run(store, readPublic), { advanced: true, daily: tag })
  assert.deepEqual(store.writes, [
    `adea/${tag}/release.json`,
    'adea/index.json',
    'adea/channels/daily.json',
  ])
  assert.equal(store.objects['adea/channels/daily.json'], store.objects[`adea/${tag}/release.json`])
  const pointer = JSON.parse(store.objects['adea/channels/daily.json'])
  assert.equal(pointer.tag, tag)
  assert.equal(pointer.channel, 'daily')
  assert.deepEqual(
    pointer.assets.map(({ name }: { name: string }) => name),
    assets.map(({ name }) => name).toSorted()
  )
  assert.deepEqual(readPublic.reads, [
    `adea/${tag}/release.json`,
    `adea/${tag}/daily-linux-x64.json`,
    `adea/${tag}/${archive.name}`,
    `adea/${tag}/pi-host-pin.json`,
  ])
  // A rerun changes nothing.
  store.writes.length = 0
  assert.deepEqual(await run(store, publicFrom(store), { publishedAt: '2026-12-16T00:00:00Z' }), {
    advanced: true,
    daily: tag,
  })
  assert.deepEqual(store.writes, [])
})

test('serves the install scripts of the released commit before Daily moves', async () => {
  const installers = { 'install.sh': '#!/bin/sh\n', 'install.ps1': 'Write-Host\n' }
  const store = memoryStore({ 'adea/install/install.sh': 'older script' })
  await run(store, publicFrom(store), { installers })
  assert.deepEqual(store.writes.slice(-3), [
    'adea/install/install.sh',
    'adea/install/install.ps1',
    'adea/channels/daily.json',
  ])
  assert.equal(store.objects['adea/install/install.sh'], installers['install.sh'])
  assert.equal(store.types['adea/install/install.ps1'], 'text/plain')
  // A rerun changes nothing.
  store.writes.length = 0
  await run(store, publicFrom(store), { installers })
  assert.deepEqual(store.writes, [])
  // A release that never becomes the Daily leaves the served scripts alone.
  const newer = memoryStore({
    'adea/channels/daily.json': releaseDocument({ tag: 'v0.161.0', publishedAt: at, assets }),
  })
  await run(newer, publicFrom(newer), { installers })
  assert.equal(newer.objects['adea/install/install.sh'], undefined)
  await assert.rejects(
    run(memoryStore(), publicFrom(store), { installers: { 'install.sh': '' } }),
    /install.sh is empty/
  )
})

test('keeps the previous pointer when adea.dev does not serve the new assets', async () => {
  const previous = releaseDocument({ tag: 'v0.144.1', publishedAt: at, assets })
  const store = memoryStore({ 'adea/channels/daily.json': previous })
  await assert.rejects(run(store, publicFrom(store, { stale: true })), /Daily not moved/)
  assert.equal(store.objects['adea/channels/daily.json'], previous)
})

test('refuses a tampered descriptor and an existing release.json with other assets', async () => {
  const store = memoryStore()
  const tampered: ReadPublic = async (path, headers) =>
    path.endsWith('daily-linux-x64.json')
      ? { status: 200, headers: new Headers(), bytes: new TextEncoder().encode('{"x":1}') }
      : publicFrom(store)(path, headers)
  await assert.rejects(run(store, tampered), /Daily not moved/)
  assert.equal(store.objects['adea/channels/daily.json'], undefined)
  const other = memoryStore({
    [`adea/${tag}/release.json`]: releaseDocument({ tag, publishedAt: at, assets: [archive] }),
  })
  await assert.rejects(run(other, publicFrom(other)), /already exists with other assets/)
  assert.deepEqual(other.writes, [])
})

test('keeps Daily when adea.dev does not serve the CLI archive or its descriptor', async () => {
  const command = { name: `adea-cli-${tag}-linux-x64.tar.gz`, size: 55, sha256: 'd'.repeat(64) }
  const discovery = {
    name: 'cli-daily-linux-x64.json',
    size: descriptor.length,
    sha256: sha(descriptor),
  }
  for (const missing of [command.name, discovery.name]) {
    const store = memoryStore()
    const served = publicFrom(store)
    const readPublic: ReadPublic = async (path, headers) =>
      path.endsWith(command.name) && missing !== command.name
        ? {
            status: 206,
            headers: new Headers({ 'content-range': `bytes 0-0/${command.size}` }),
            bytes: new Uint8Array(1),
          }
        : path.endsWith(missing)
          ? { status: 404, headers: new Headers(), bytes: new Uint8Array() }
          : served(path, headers)
    await assert.rejects(
      run(store, readPublic, { assets: [...assets, command, discovery] }),
      /Daily not moved/
    )
    assert.equal(store.objects['adea/channels/daily.json'], undefined)
  }
})

test('never moves Daily back to an older tag', async () => {
  const newer = releaseDocument({ tag: 'v0.161.0', publishedAt: at, assets })
  const store = memoryStore({ 'adea/channels/daily.json': newer })
  assert.deepEqual(await run(store, publicFrom(store)), { advanced: false, daily: 'v0.161.0' })
  assert.equal(store.objects['adea/channels/daily.json'], newer)
})

test('rows and ledger are validated', () => {
  assert.throws(
    () => releaseDocument({ tag, publishedAt: at, assets: [archive, archive] }),
    /Duplicate/
  )
  assert.throws(
    () => releaseDocument({ tag, publishedAt: at, assets: [{ ...archive, name: '../x' }] }),
    /Invalid release asset/
  )
  assert.throws(() => releaseDocument({ tag: 'v1.0', publishedAt: at, assets }), /tag/)
  const ledger = ledgerDocument(
    JSON.stringify({
      schema: 1,
      app: 'adea',
      releases: [{ tag: 'v0.144.1', sourceSha: 'e'.repeat(40) }],
    }),
    { app: 'adea', tag, sourceSha: source, publishedAt: at }
  )
  assert.deepEqual(
    JSON.parse(ledger ?? 'null').releases.map(({ tag: listed }: { tag: string }) => listed),
    [tag, 'v0.144.1']
  )
  assert.equal(
    ledgerDocument(ledger, { app: 'adea', tag, sourceSha: source, publishedAt: at }),
    null
  )
  assert.throws(
    () => ledgerDocument(ledger, { app: 'adea', tag, sourceSha: 'f'.repeat(40), publishedAt: at }),
    /another commit/
  )
})

test('the R2 store needs all three protected credentials', () => {
  assert.throws(() => r2Store({}), /Missing protected R2/)
  const made: { bucket?: string; endpoint?: string }[] = []
  function Client(options: { bucket?: string; endpoint?: string }) {
    made.push(options)
  }
  r2Store(
    {
      CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 'secret',
    },
    Client
  )
  assert.equal(made[0].bucket, 'adea-releases')
  assert.equal(made[0].endpoint, `https://${'0'.repeat(32)}.r2.cloudflarestorage.com`)
})

test('the public reader asks adea.dev without following redirects', async () => {
  const seen: [string, RequestRedirect | undefined, string | undefined][] = []
  const read = publicFeed(async (url, init) => {
    seen.push([url, init.redirect, (init.headers as Record<string, string>).range])
    return new Response('{}', { status: 200 })
  })
  const { status } = await read('adea/v0.160.0/release.json', { range: 'bytes=0-0' })
  assert.equal(status, 200)
  assert.deepEqual(seen, [
    ['https://adea.dev/releases/adea/v0.160.0/release.json', 'error', 'bytes=0-0'],
  ])
})
