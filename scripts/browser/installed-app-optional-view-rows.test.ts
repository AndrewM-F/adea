// The optional-view rows against a scripted client in a real Chromium.
//
// This file lives outside the `scripts/*.test.ts` unit glob because it launches Chromium; run it
// with `bun run test:browser:installed-optional-view-rows`.
//
// The fixture below is a tiny page that implements the rail and App Library contract the rows
// read (the `Workspace views` group, `Enable <name>` / `Disable <name>` tiles, the stored
// `adea:rail-preferences:v1` record). Each defect switch breaks one promise, and the row that
// owns that promise must fail while the others keep their verdicts. The product itself is
// exercised by apps/web/e2e/installed-optional-view-rows.spec.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS,
  runInstalledAppOptionalViewRows,
} from '../installed-app/installed-app-optional-view-rows'

type Defect = 'none' | 'virtual-default' | 'sim-fetch' | 'no-persist' | 'drop-unknown' | 'erase-bad'

function fixturePage(defect: Defect): string {
  return `<!doctype html><html><body><div id="root"></div><script>
const KEY = 'adea:rail-preferences:v1', QUARANTINE = 'adea:rail-preferences:quarantine:v1'
const DEFECT = ${JSON.stringify(defect)}
const NAMES = { virtual: 'Virtual', kanban: 'Kanban', 'source-control': 'Source control' }
const LABELS = { agent: 'Agent view', dev: 'Dev view', virtual: 'Virtual view', kanban: 'Kanban', 'source-control': 'Source control' }
const defaults = () => ({ version: 1, order: DEFECT === 'virtual-default' ? ['agent', 'dev', 'virtual'] : ['agent', 'dev'], hidden: [] })
function read() {
  const raw = localStorage.getItem(KEY)
  if (raw === null) return defaults()
  try {
    const record = JSON.parse(raw)
    if (record.version !== 1 || !Array.isArray(record.order)) throw new Error('bad')
    for (const id of ['agent', 'dev']) if (!record.order.includes(id)) record.order.push(id)
    return record
  } catch {
    if (DEFECT === 'erase-bad') localStorage.removeItem(KEY)
    else localStorage.setItem(QUARANTINE, raw)
    return defaults()
  }
}
let prefs = read(), library = false
const enabled = (id) => prefs.order.includes(id) && !prefs.hidden.includes(id)
function write() {
  if (DEFECT === 'no-persist') return
  const record = DEFECT === 'drop-unknown'
    ? { ...prefs, order: prefs.order.filter((id) => !id.startsWith('app:')), hidden: prefs.hidden.filter((id) => !id.startsWith('app:')) }
    : prefs
  localStorage.setItem(KEY, JSON.stringify(record))
}
function setEnabled(id, on) {
  if (on && !prefs.order.includes(id)) prefs.order.push(id)
  prefs.hidden = on ? prefs.hidden.filter((h) => h !== id) : [...new Set([...prefs.hidden, id])]
  write(); render()
}
function render() {
  const views = prefs.order.filter((id) => LABELS[id] && enabled(id))
  let html = '<div role="group" aria-label="Workspace views">' + views.map((id) => '<button data-row-id="rail-view:' + id + '" aria-label="' + LABELS[id] + '">' + LABELS[id] + '</button>').join('') + '</div><button aria-label="App Library" id="lib">App Library</button>'
  if (library) html += '<h1>App Library</h1>' + Object.keys(NAMES).map((id) => '<button data-tile="' + id + '" aria-label="' + (enabled(id) ? 'Disable ' : 'Enable ') + NAMES[id] + '">' + NAMES[id] + '</button>').join('')
  document.getElementById('root').innerHTML = html
  document.getElementById('lib').onclick = () => { library = true; render() }
  for (const tile of document.querySelectorAll('[data-tile]')) tile.onclick = () => setEnabled(tile.dataset.tile, !enabled(tile.dataset.tile))
}
render()
if (DEFECT === 'sim-fetch') fetch('/assets/agent-sim/scene.glb').catch(() => undefined)
</script></body></html>`
}

const servers: Server[] = []
const origins = new Map<Defect, string>()
const directory = mkdtempSync(join(tmpdir(), 'optional-view-rows-'))

beforeAll(async () => {
  for (const defect of [
    'none',
    'virtual-default',
    'sim-fetch',
    'no-persist',
    'drop-unknown',
    'erase-bad',
  ] as const) {
    const server = createServer((request, response) => {
      if (request.url === '/' || request.url?.startsWith('/?')) {
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end(fixturePage(defect))
        return
      }
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    servers.push(server)
    origins.set(defect, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
  }
})

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))))
  rmSync(directory, { recursive: true, force: true })
})

async function statuses(defect: Defect) {
  const rows = await runInstalledAppOptionalViewRows(
    origins.get(defect)!,
    join(directory, defect),
    { railTimeoutMs: 5_000 }
  )
  return Object.fromEntries(rows.map((entry) => [entry.id, entry.status]))
}

describe('the rows in Chromium against a scripted client', () => {
  test('a client that keeps every promise passes every row', async () => {
    const rows = await runInstalledAppOptionalViewRows(
      origins.get('none')!,
      join(directory, 'ok'),
      {
        railTimeoutMs: 5_000,
      }
    )
    expect(rows.map((entry) => entry.id)).toEqual([...INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS])
    expect(rows.filter((entry) => entry.status !== 'pass')).toEqual([])
    for (const entry of rows) expect(entry.ok).toBe(true)
  }, 60_000)

  test('Virtual on by default fails the first-install and explicit-enable rows', async () => {
    const result = await statuses('virtual-default')
    expect(result['ui-first-install-rail-shows-only-agent-and-dev']).toBe('fail')
    expect(result['ui-optional-views-need-an-explicit-enable']).toBe('fail')
  }, 60_000)

  test('a Sim fetch before opt-in fails only the no-Sim row', async () => {
    const result = await statuses('sim-fetch')
    expect(result['ui-no-agent-sim-request-before-opt-in']).toBe('fail')
    expect(result['ui-first-install-rail-shows-only-agent-and-dev']).toBe('pass')
    expect(result['ui-enabling-adds-each-optional-view']).toBe('pass')
  }, 60_000)

  test('a choice that is not persisted fails the reload rows', async () => {
    const result = await statuses('no-persist')
    expect(result['ui-enabling-adds-each-optional-view']).toBe('pass')
    expect(result['ui-enabled-views-survive-reload']).toBe('fail')
    expect(result['ui-re-enabling-restores-the-view-across-reload']).toBe('fail')
  }, 60_000)

  test('dropping unknown ids on write fails the unknown-id row', async () => {
    const result = await statuses('drop-unknown')
    expect(result['ui-unknown-view-ids-survive-a-write']).toBe('fail')
    expect(result['ui-older-record-keeps-its-explicit-views']).toBe('pass')
  }, 60_000)

  test('erasing an unreadable record instead of quarantining it fails the quarantine row', async () => {
    const result = await statuses('erase-bad')
    expect(result['ui-unreadable-record-falls-back-and-is-quarantined']).toBe('fail')
  }, 60_000)

  test('an unreachable origin records one failed row and does not throw', async () => {
    const rows = await runInstalledAppOptionalViewRows(
      'http://127.0.0.1:9/',
      join(directory, 'down'),
      { railTimeoutMs: 1_000 }
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe('ui-optional-view-rows-completed')
    expect(rows[0]?.status).toBe('fail')
  }, 60_000)
})
