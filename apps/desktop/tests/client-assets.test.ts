import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { insertHeadScripts, serveDesktopClient } from '../shell/src/client-assets'

// Request decoding, traversal and link checks are covered where serveClient
// lives, in adea-ai/app-framework. This suite checks Adea's own policy.
const root = await mkdtemp(join(tmpdir(), 'stale-desktop-client-'))
await mkdir(join(root, 'assets/agent-sim'), { recursive: true })
await writeFile(join(root, 'index.html'), '<main>Chat and Dev</main>')
await writeFile(join(root, 'assets/agent-sim/engine.js'), 'private-stale-engine')
afterAll(() => rm(root, { recursive: true, force: true }))

for (const path of ['/assets/agent-sim/engine.js', '/ASSETS/%61gent-sim/engine.js']) {
  test(`refuses a stale Agent Sim pack at ${path}`, async () => {
    const response = await serveDesktopClient(new Request(`http://localhost${path}`), root)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
  })
}

test('injects the bridge into each served document', async () => {
  const html = await serveDesktopClient(
    new Request('http://localhost/workspace'),
    root,
    (body, incoming) => body + new URL(incoming.url).pathname
  )
  expect(await html.text()).toBe('<main>Chat and Dev</main>/workspace')
})

// Solid hydrates the prerendered document shell by walking <head> from its first child, so a
// script put ahead of the server-rendered head nodes made that walk fail and the window stayed
// empty. The shell's scripts go last in <head>: still classic scripts that run before <body>,
// and so before the app's module script, is parsed.
test('adds the shell scripts at the end of the head, leaving its first node in place', () => {
  const html =
    '<!DOCTYPE html><html lang="en"><head><!--$--><script>hydration()</script><!--/--><meta name="a"></head><body><script type="module" src="/app.js"></script></body></html>'
  const served = insertHeadScripts(html, '<script src="/__adea/bridge.js"></script>')
  expect(served).toBe(
    '<!DOCTYPE html><html lang="en"><head><!--$--><script>hydration()</script><!--/--><meta name="a"><script src="/__adea/bridge.js"></script></head><body><script type="module" src="/app.js"></script></body></html>'
  )
})

test('adds the shell scripts to a document without a closing head tag', () => {
  expect(
    insertHeadScripts('<html><head><title>x</title><body></body></html>', '<script>s</script>')
  ).toBe('<html><head><script>s</script><title>x</title><body></body></html>')
})

const IMMUTABLE = 'public, max-age=31536000, immutable'
const roots: string[] = []
afterAll(() => Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))))

async function hashedClient(manifest: (digest: string) => unknown) {
  const client = await mkdtemp(join(tmpdir(), 'hashed-desktop-client-'))
  roots.push(client)
  const chunk = 'export const ready = true\n'
  await mkdir(join(client, 'assets'), { recursive: true })
  await writeFile(join(client, 'index.html'), '<main>Adea</main>')
  await writeFile(join(client, 'assets/index-AbC123.js'), chunk)
  const digest = new Bun.CryptoHasher('sha256').update(chunk).digest('hex')
  await writeFile(join(client, 'client-assets-manifest.json'), JSON.stringify(manifest(digest)))
  return client
}

test('serves verified hashed assets immutable and documents no-store', async () => {
  const client = await hashedClient((sha256) => ({
    format: 'adea-client-assets-v1',
    assets: [{ path: '/assets/index-AbC123.js', sha256 }],
  }))
  for (let load = 0; load < 2; load += 1) {
    const asset = await serveDesktopClient(
      new Request('http://localhost/assets/index-AbC123.js'),
      client
    )
    expect(asset.status).toBe(200)
    expect(asset.headers.get('cache-control')).toBe(IMMUTABLE)
    expect(asset.headers.get('content-type')).toBe('text/javascript')
    expect(await asset.text()).toBe('export const ready = true\n')
  }
  const document = await serveDesktopClient(new Request('http://localhost/'), client)
  expect(document.headers.get('cache-control')).toBe('no-store')
})

test('does not cache an asset whose bytes differ from the manifest', async () => {
  const client = await hashedClient(() => ({
    format: 'adea-client-assets-v1',
    assets: [{ path: '/assets/index-AbC123.js', sha256: '0'.repeat(64) }],
  }))
  const asset = await serveDesktopClient(
    new Request('http://localhost/assets/index-AbC123.js'),
    client
  )
  expect(asset.status).toBe(200)
  expect(asset.headers.get('cache-control')).toBe('no-store')
})

test('answers a missing hashed asset 404 instead of the document', async () => {
  const client = await hashedClient(() => ({ format: 'adea-client-assets-v1', assets: [] }))
  const missing = await serveDesktopClient(
    new Request('http://localhost/assets/index-Gone99.js'),
    client
  )
  expect(missing.status).toBe(404)
})
