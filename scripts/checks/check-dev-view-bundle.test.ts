import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

import { inspectDevViewAssets, inspectDevViewChunks } from './check-dev-view-bundle.ts'

const maxBytes = 112 * 1024
const maxGzipBytes = 34 * 1024

test('measures emitted JavaScript files and ignores non-script assets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-dev-chunks-'))
  try {
    const entry = devEntry(0).source
    const layout = layoutRenderer(0).source
    writeFileSync(join(directory, 'src-entry.js'), entry)
    writeFileSync(join(directory, 'layout-view.js'), layout)
    // The same markers in a non-script file must not create duplicate chunks.
    writeFileSync(join(directory, 'source-map.txt'), entry + layout)
    const measured = await inspectDevViewAssets(directory)
    expect(measured.entry).toMatchObject({
      file: 'src-entry.js',
      bytes: Buffer.byteLength(entry),
      gzipBytes: gzipSync(entry).byteLength,
    })
    expect(measured.layout).toMatchObject({
      file: 'layout-view.js',
      bytes: Buffer.byteLength(layout),
      gzipBytes: gzipSync(layout).byteLength,
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function devEntry(bytes: number, gzipBytes = 1_000) {
  return {
    file: 'src-entry.js',
    bytes,
    gzipBytes,
    source: 'const paneLabel="Developer workspace panes";import(`./layout-view.js`);',
  }
}

function layoutRenderer(bytes: number, gzipBytes = 1_000) {
  return {
    file: 'layout-view.js',
    bytes,
    gzipBytes,
    source: 'const centerLabel="Developer center panes";',
  }
}

test('rejects an over-budget combined route when both chunks individually fit', () => {
  expect(() => inspectDevViewChunks([devEntry(80_012), layoutRenderer(34_677)])).toThrow(
    'Dev View entry src-entry.js (80012 bytes) plus layout renderer layout-view.js (34677 bytes) totals 114689 bytes; budget is 114688 bytes'
  )
})

test('accepts an entry and renderer whose combined size equals the raw cap', () => {
  expect(inspectDevViewChunks([devEntry(50_000), layoutRenderer(maxBytes - 50_000)])).toMatchObject(
    {
      entry: { bytes: 50_000 },
      layout: { bytes: maxBytes - 50_000 },
    }
  )
})

test('enforces a separate gzip cap on the entry and layout pair', () => {
  expect(() =>
    inspectDevViewChunks([
      devEntry(40_000, 20_000),
      layoutRenderer(34_000, maxGzipBytes - 20_000 + 1),
    ])
  ).toThrow(
    `Dev View entry src-entry.js (20000 gzip bytes) plus layout renderer layout-view.js (${maxGzipBytes - 20_000 + 1} gzip bytes) totals ${maxGzipBytes + 1} gzip bytes; budget is ${maxGzipBytes} bytes`
  )
})

test('fails closed when the Dev entry does not dynamically import the measured renderer', () => {
  expect(() =>
    inspectDevViewChunks([
      {
        ...devEntry(40_000),
        source: 'const a="Developer workspace panes";',
      },
      layoutRenderer(34_209),
    ])
  ).toThrow(
    'Dev View entry chunk src-entry.js does not dynamically import layout renderer layout-view.js'
  )
})

test('allows lazy imports from the initial shell', () => {
  expect(() =>
    inspectDevViewChunks([
      devEntry(40_000),
      layoutRenderer(34_209),
      {
        file: 'workspace-navigation-entry-abc.js',
        bytes: 10,
        gzipBytes: 10,
        source: 'import("./workspace-mount-abc.js");',
      },
      {
        file: 'workspace-mount-abc.js',
        bytes: 10,
        gzipBytes: 10,
        source: 'import("./src-entry.js");',
      },
    ])
  ).not.toThrow()
})

test('rejects an initial shell chunk that statically imports the Dev entry', () => {
  expect(() =>
    inspectDevViewChunks([
      devEntry(40_000),
      layoutRenderer(34_209),
      {
        file: 'workspace-navigation-entry-abc.js',
        bytes: 10,
        gzipBytes: 10,
        source: 'import "./workspace-mount-abc.js";',
      },
      {
        file: 'workspace-mount-abc.js',
        bytes: 10,
        gzipBytes: 10,
        source: 'import "./src-entry.js";',
      },
    ])
  ).toThrow('src-entry.js eagerly imports Dev View entry')
})

const readSource = (path: string) => readFileSync(resolve(import.meta.dir, '../..', path), 'utf8')

test("loads Dev View only through the Dev app's lazy region and the shell's app preloader", () => {
  const navigation = readSource('apps/web/src/components/workspace-navigation.tsx')
  const app = readSource('packages/apps/src/dev/app.ts')
  const view = readSource('packages/apps/src/dev/dev-app-view.tsx')
  const preloadStart = navigation.indexOf('function preloadView(')
  const preloadEnd = navigation.indexOf('\n}', preloadStart) + 2
  const preload = navigation.slice(preloadStart, preloadEnd)

  // The Dev app's main region is its only way in, and it stays lazy.
  expect(app).toContain("main: () => import('./dev-app-view')")
  expect(app).not.toMatch(/from\s*['"]@adea-ai\/dev-view['"]/)
  // A bare namespace import keeps every barrel export (the DEV-only fixture
  // workspace among them) in the production Dev entry chunk.
  expect(view).toMatch(/import \{[^}]*\bDevWorkspaceEntry\b[^}]*\} from '@adea-ai\/dev-view'/)
  expect(view).not.toMatch(/import \* as \w+ from '@adea-ai\/dev-view'/)
  expect(view).toContain(
    "import.meta.env.DEV\n    ? await import('@adea-ai/dev-view/fixtures/sidebar')"
  )
  // The shell preloads Dev through the SDK's region loader, never by importing the Dev entry.
  expect(preload).toContain('preloadApp(nextView)')
  expect(navigation).toContain('void preloadAppRegion(definition)')
  expect(navigation).toContain("when={view() !== 'dev'}")
  expect(navigation).not.toMatch(/(?:from\s*|import\()\s*['"]@adea-ai\/dev-view['"]/)
})

function workspaceMountChunk(source: string) {
  return { file: 'workspace-mount-abc.js', bytes: 10, gzipBytes: 10, source }
}

test('an initial chunk may carry the BrowserLane reply decoder, never the browser pane', () => {
  // The Dev Runtime decoders name the `BrowserLane` reply type; the workspace mount loads them.
  expect(() =>
    inspectDevViewChunks([
      devEntry(40_000),
      layoutRenderer(34_209),
      workspaceMountChunk('if(e===`BrowserLane`){}'),
    ])
  ).not.toThrow()
  expect(() =>
    inspectDevViewChunks([
      devEntry(40_000),
      layoutRenderer(34_209),
      workspaceMountChunk('const label="Browser navigation";'),
    ])
  ).toThrow('workspace-mount-abc.js eagerly contains Browser navigation')
})

test('measures the desktop client, the build that carries the workspace', () => {
  const check = readFileSync(resolve(import.meta.dir, 'check-dev-view-bundle.ts'), 'utf8')
  expect(check).toContain("'apps/web/dist-desktop/client/assets'")
  const packageJson = JSON.parse(
    readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf8')
  ) as { scripts: Record<string, string> }
  expect(packageJson.scripts['test:bundle:dev-view']).toStartWith(
    'bun apps/desktop/scripts/client.ts &&'
  )
})
