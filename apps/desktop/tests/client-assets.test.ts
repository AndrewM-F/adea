import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HEAD_ORDER_SCRIPT,
  insertHeadScripts,
  serveDesktopClient,
} from '../shell/src/client-assets'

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
    `<!DOCTYPE html><html lang="en"><head><!--$--><script>hydration()</script><!--/--><meta name="a">${HEAD_ORDER_SCRIPT}<script src="/__adea/bridge.js"></script></head><body><script type="module" src="/app.js"></script></body></html>`
  )
})

// `$'` in a string replacement expands to the rest of the document: the head-order script
// compares against '$', so a string replacement would paste the rest of the document there.
test('inserts scripts verbatim, without expanding replacement patterns', () => {
  const html = '<html><head><meta name="a"></head><body>rest</body></html>'
  const scripts = '<script>a===\'$\';b="$&";c="$`"</script>'
  expect(insertHeadScripts(html, scripts)).toBe(
    `<html><head><meta name="a">${HEAD_ORDER_SCRIPT}${scripts}</head><body>rest</body></html>`
  )
})

// Electrobun's CEF response filter puts its preload <script> straight after <head>, and the
// preload prepends <style> elements, so hydration started on them and the window stayed blank.
test('the head-order script moves nodes ahead of the server-rendered head to its end', () => {
  const node = (name: string, data?: string) => ({
    name,
    nodeType: data === undefined ? 1 : 8,
    data,
  })
  type FakeNode = ReturnType<typeof node> & { nextSibling?: FakeNode | null }
  const children: FakeNode[] = [
    node('STYLE'),
    node('SCRIPT'),
    node('#', '$'),
    node('META'),
    node('#', '/'),
  ]
  const head = {
    get firstChild() {
      return children[0] ?? null
    },
    appendChild(child: FakeNode) {
      children.splice(children.indexOf(child), 1)
      children.push(child)
    },
  }
  const link = () =>
    children.forEach((child, index) => (child.nextSibling = children[index + 1] ?? null))
  link()
  const original = head.appendChild.bind(head)
  head.appendChild = (child: FakeNode) => {
    original(child)
    link()
  }
  const body = HEAD_ORDER_SCRIPT.replace(/^<script>/, '').replace(/<\/script>$/, '')
  new Function('document', body)({ head })
  expect(children.map((child) => child.data ?? child.name)).toEqual([
    '$',
    'META',
    '/',
    'STYLE',
    'SCRIPT',
  ])
})

test('the head-order script leaves a head without the server marker alone', () => {
  const children = [{ nodeType: 1, data: undefined, nextSibling: null }]
  const head = { firstChild: children[0], appendChild: () => expect.unreachable() }
  const body = HEAD_ORDER_SCRIPT.replace(/^<script>/, '').replace(/<\/script>$/, '')
  new Function('document', body)({ head })
  expect(head.firstChild).toBe(children[0])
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
