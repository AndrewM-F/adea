import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveDesktopClient } from '../shell/src/client-assets'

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
