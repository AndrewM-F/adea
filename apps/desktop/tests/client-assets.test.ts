import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createBootClient,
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

type FakeNode = { name: string; nodeType: number; data?: string; nextSibling?: FakeNode | null }
const fakeNode = (name: string, data?: string): FakeNode => ({
  name,
  nodeType: data === undefined ? 1 : 8,
  data,
})

/** A head over `children` and a document whose DOMContentLoaded listeners run in order. */
function fakeDocument(children: FakeNode[]) {
  const link = () =>
    children.forEach((child, index) => {
      child.nextSibling = children[index + 1] ?? null
      ;(child as FakeNode & { parentNode?: unknown }).parentNode = head
    })
  const head = {
    get firstChild() {
      return children[0] ?? null
    },
    appendChild(child: FakeNode) {
      const index = children.indexOf(child)
      if (index !== -1) children.splice(index, 1)
      children.push(child)
      link()
    },
    insertBefore(child: FakeNode, reference: FakeNode | null) {
      children.splice(reference ? children.indexOf(reference) : children.length, 0, child)
      link()
    },
  }
  link()
  const listeners: Array<() => void> = []
  const document = {
    head,
    addEventListener(type: string, listener: () => void) {
      if (type === 'DOMContentLoaded') listeners.push(listener)
    },
  }
  return {
    document,
    head,
    order: () => children.map((child) => child.data ?? child.name),
    remove: (index: number) => {
      const [child] = children.splice(index, 1)
      ;(child as FakeNode & { parentNode?: unknown }).parentNode = null
      link()
    },
    contentLoaded: () => listeners.splice(0).forEach((listener) => listener()),
  }
}

const headOrderBody = HEAD_ORDER_SCRIPT.replace(/^<script>/, '').replace(/<\/script>$/, '')
const runHeadOrder = (document: unknown) => new Function('document', headOrderBody)(document)

// Electrobun's CEF response filter puts its preload <script> straight after <head>, and the
// preload prepends <style> elements, so hydration started on them and the window stayed blank.
test('the head-order script moves nodes ahead of the server-rendered head to its end', () => {
  const page = fakeDocument([
    fakeNode('STYLE'),
    fakeNode('SCRIPT'),
    fakeNode('#', '$'),
    fakeNode('META'),
    fakeNode('#', '/'),
  ])
  runHeadOrder(page.document)
  expect(page.order()).toEqual(['$', 'META', '/', 'STYLE', 'SCRIPT'])
  page.contentLoaded()
  expect(page.order()).toEqual(['$', 'META', '/', 'STYLE', 'SCRIPT'])
})

// Under WKWebView (the native renderer) the preload is a document-start user script that runs
// before there is a head, so it puts its <style> elements first in the head on DOMContentLoaded,
// after the head-order script has run and before hydration starts: the window stayed black
// (adea#14 note_4336892515, Mac runs B and C on main f6df514c6).
test('the head-order script also moves nodes the native preload adds on DOMContentLoaded', () => {
  const page = fakeDocument([])
  // The preload's listeners are added at document start, before any page script.
  const preloadStyle = fakeNode('STYLE')
  page.document.addEventListener('DOMContentLoaded', () =>
    page.head.insertBefore(preloadStyle, page.head.firstChild)
  )
  page.document.addEventListener('DOMContentLoaded', () =>
    page.head.appendChild(fakeNode('OVERSCROLL'))
  )
  // Then the parser builds the server-rendered head and reaches the shell's scripts.
  for (const child of [fakeNode('#', '$'), fakeNode('META'), fakeNode('#', '/')])
    page.head.appendChild(child)
  runHeadOrder(page.document)
  expect(page.order()).toEqual(['$', 'META', '/'])
  page.contentLoaded()
  expect(page.order()).toEqual(['$', 'META', '/', 'OVERSCROLL', 'STYLE'])
  expect(page.head.firstChild?.data).toBe('$')
})

test('the head-order script leaves a head without the server marker alone', () => {
  const children = [{ nodeType: 1, data: undefined, nextSibling: null }]
  const head = { firstChild: children[0], appendChild: () => expect.unreachable() }
  runHeadOrder({ head, addEventListener: () => expect.unreachable() })
  expect(head.firstChild).toBe(children[0])
})

// Without this guard, a marker that is no longer in the head would never become its first child.
test('the head-order script leaves the head alone once the server marker is gone', () => {
  const page = fakeDocument([fakeNode('#', '$'), fakeNode('META')])
  runHeadOrder(page.document)
  page.remove(0)
  page.head.insertBefore(fakeNode('STYLE'), page.head.firstChild)
  page.contentLoaded()
  expect(page.order()).toEqual(['STYLE', 'META'])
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

const starting = await mkdtemp(join(tmpdir(), 'starting-desktop-client-'))
await mkdir(join(starting, 'assets'), { recursive: true })
await writeFile(
  join(starting, 'index.html'),
  '<html><head><meta name="a"></head><body>b</body></html>'
)
await writeFile(join(starting, 'assets/app-1.js'), 'app()')
afterAll(() => rm(starting, { recursive: true, force: true }))
const windowDocument = { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' }

describe('while the shell is starting', () => {
  const start = () => {
    const boot = Promise.withResolvers<void>()
    let made = 0
    const serve = createBootClient({
      clientRoot: starting,
      ready: boot.promise,
      isWindowDocument: (request) => request.headers.get('sec-fetch-dest') === 'document',
      launchScript: () => `token=${++made}`,
    })
    const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      serve(new Request(`http://localhost${path}`, { headers, method }))
    return { boot, get }
  }

  test('sends the built files at once', async () => {
    const { get } = start()
    expect(await (await get('/assets/app-1.js'))?.text()).toBe('app()')
    expect((await get('/assets/app-2.js'))?.status).toBe(404)
  })

  test('sends the window document at once and holds its launch script until the boot is done', async () => {
    const { boot, get } = start()
    const document = await get('/', windowDocument)
    expect(document?.headers.get('cache-control')).toBe('no-store')
    const html = await document!.text()
    const address =
      /<script src="(\/__adea\/launch\.js\?document=[\w-]{36})"><\/script><script src="\/__adea\/bridge\.js"><\/script><\/head><body>b<\/body>/
    const launch = address.exec(html)?.[1]
    expect(launch).toBeDefined()

    const own = { 'sec-fetch-dest': 'script', 'sec-fetch-site': 'same-origin' }
    let sent = false
    const script = get(launch!, own).then((response) => {
      sent = true
      return response
    })
    await Bun.sleep(5)
    expect(sent).toBe(false)
    boot.resolve()
    const response = await script
    expect(await response?.text()).toBe('token=1')
    expect(response?.headers.get('cache-control')).toBe('no-store')
    // The engine may ask twice (preload, then parse); the page still gets the one bootstrap.
    expect(await (await get(launch!, own))?.text()).toBe('token=1')

    // Nothing but the window's own script element is given it.
    for (const headers of [
      {},
      { ...own, 'sec-fetch-site': 'cross-site' },
      { ...own, 'sec-fetch-dest': 'empty' },
    ])
      expect((await get(launch!, headers))?.status).toBe(404)
    expect((await get('/__adea/launch.js?document=guess', own))?.status).toBe(404)
  })

  for (const [name, path, headers, method] of [
    ['the bridge', '/__adea/bridge.js', {}, 'GET'],
    ['a cloud call', '/api/session', {}, 'GET'],
    ['an installed app', '/__apps/notes/1/index.js', {}, 'GET'],
    ['a page request without fetch metadata', '/', {}, 'GET'],
    ['a framed page', '/', { 'sec-fetch-dest': 'iframe' }, 'GET'],
    ['another window', '/?window=2', windowDocument, 'GET'],
    ['a framed file', '/assets/app-1.js', { 'sec-fetch-dest': 'iframe' }, 'GET'],
    ['a write', '/assets/app-1.js', {}, 'POST'],
  ] as const) {
    test(`leaves ${name} for the finished shell`, async () => {
      expect(await start().get(path, headers, method)).toBeUndefined()
    })
  }
})
