import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import {
  clientAssetAssetEvidenceKey,
  clientAssetChunkEvidenceKey,
} from '@adea-ai/app-framework/client-asset-manifest'
import {
  assertDesktopClientAssetManifestCovers,
  createDesktopClientAssetManifest,
  desktopClientAssetSourceEvidenceKey,
} from '../start/desktop-client-manifest.ts'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const record = (map: Map<string, number>, key: string | undefined) => {
  if (key) map.set(key, (map.get(key) ?? 0) + 1)
}

type FixtureChunk = {
  type: 'chunk'
  fileName: string
  name: string
  isEntry: boolean
  facadeModuleId?: string | null
  moduleIds?: readonly string[]
  code: string
}

function chunk(
  fileName: string,
  name: string,
  options: { isEntry?: boolean; facadeModuleId?: string | null; moduleIds?: readonly string[] } = {}
): FixtureChunk {
  return {
    type: 'chunk',
    fileName,
    name,
    isEntry: options.isEntry ?? false,
    facadeModuleId: options.facadeModuleId ?? null,
    moduleIds: options.moduleIds ?? [],
    code: `export const value = ${JSON.stringify(fileName)}\n`,
  }
}

function asset(fileName: string, name: string | undefined, source: string) {
  return { type: 'asset' as const, fileName, ...(name === undefined ? {} : { name }), source }
}

describe('createDesktopClientAssetManifest', () => {
  const boot = chunk('assets/boot-aaaa1111.js', 'boot', { isEntry: true })
  const dynamic = chunk('assets/workspace-mount-bbbb2222.js', 'workspace-mount', {
    facadeModuleId: '/repo/apps/web/src/start/workspace-mount.tsx',
    moduleIds: ['/repo/apps/web/src/start/workspace-mount.tsx'],
  })
  const explicit = chunk('assets/manual-cccc3333.js', 'manual')
  const duplicateEvidence = chunk('assets/duplicate-dddd4444.js', 'duplicate')
  const cssA = asset('assets/browser-pane-DQDWXmpw.css', 'browser-pane.css', '.a{}')
  const cssB = asset('assets/browser-pane-DxWYSYbz.css', 'browser-pane.css', '.b{}')
  const sameSourceA = asset('assets/same-11111111.css', 'same.css', '.same{}')
  const sameSourceB = asset('assets/same-22222222.css', 'same.css', '.same{}')
  const worker = asset('assets/diff-render.worker-33333333.js', undefined, 'self.onmessage=()=>{}')
  const unnamedPlain = asset('assets/worker.js', undefined, 'self.onmessage=()=>{}')
  const explicitNamed = asset('assets/explicit-44444444.css', 'explicit.css', '.x{}')
  const outside = chunk('start-assets/outside-55555555.js', 'outside')
  const mapAsset = asset('assets/boot-aaaa1111.js.map', 'boot.js.map', '{}')

  const bundle = {
    'assets/boot-aaaa1111.js': boot,
    'assets/workspace-mount-bbbb2222.js': dynamic,
    'assets/manual-cccc3333.js': explicit,
    'assets/duplicate-dddd4444.js': duplicateEvidence,
    'assets/browser-pane-DQDWXmpw.css': cssA,
    'assets/browser-pane-DxWYSYbz.css': cssB,
    'assets/same-11111111.css': sameSourceA,
    'assets/same-22222222.css': sameSourceB,
    'assets/diff-render.worker-33333333.js': worker,
    'assets/worker.js': unnamedPlain,
    'assets/explicit-44444444.css': explicitNamed,
    'start-assets/outside-55555555.js': outside,
    'assets/boot-aaaa1111.js.map': mapAsset,
  }

  const naming = new Map<string, number>()
  record(naming, clientAssetChunkEvidenceKey(boot))
  // Rolldown hands the naming callback isEntry: true for a chunk emitted with false.
  record(naming, clientAssetChunkEvidenceKey({ ...dynamic, isEntry: true }))
  record(naming, clientAssetChunkEvidenceKey(duplicateEvidence))
  record(naming, clientAssetChunkEvidenceKey(duplicateEvidence))
  record(naming, clientAssetAssetEvidenceKey(cssA))
  record(naming, clientAssetAssetEvidenceKey(cssB))
  record(naming, clientAssetAssetEvidenceKey(sameSourceA))

  const sources = new Map<string, number>()
  record(sources, desktopClientAssetSourceEvidenceKey(cssA))
  record(sources, desktopClientAssetSourceEvidenceKey(cssB))
  record(sources, desktopClientAssetSourceEvidenceKey(sameSourceA))

  const manifest = createDesktopClientAssetManifest(bundle, naming, sources)
  const included = [boot, dynamic, cssA, cssB, worker]

  test('covers every build-named hashed asset, including dynamic entries and workers', () => {
    expect(manifest.format).toBe('adea-client-assets-v1')
    expect(manifest.assets.map(({ path }) => path)).toEqual(
      included.map(({ fileName }) => `/${fileName}`).toSorted()
    )
    for (const item of included) {
      expect(manifest.assets.find(({ path }) => path === `/${item.fileName}`)).toEqual({
        path: `/${item.fileName}`,
        sha256: sha256('code' in item ? item.code : String(item.source)),
      })
    }
  })

  test('keeps ambiguous and explicit-fileName outputs out of the allowlist', () => {
    const paths = new Set(manifest.assets.map(({ path }) => path))
    for (const item of [explicit, duplicateEvidence, sameSourceA, sameSourceB])
      expect(paths.has(`/${item.fileName}`)).toBe(false)
    for (const item of [unnamedPlain, explicitNamed, outside, mapAsset])
      expect(paths.has(`/${item.fileName}`)).toBe(false)
  })

  test('asset callback evidence tolerates the internal trailing Vite marker', () => {
    const source = '.a{}\n'
    expect(desktopClientAssetSourceEvidenceKey({ name: 'a.css', source })).toBe(
      desktopClientAssetSourceEvidenceKey({ name: 'a.css', source: `${source}/*$vite$:1*/` })
    )
  })

  test('assertDesktopClientAssetManifestCovers requires emitted assets and startup chunks', () => {
    const manifestText = JSON.stringify(manifest)
    const emitted = included.map(({ fileName }) => `/${fileName}`)
    const startup = [`/${boot.fileName}`]
    expect(() =>
      assertDesktopClientAssetManifestCovers(manifestText, emitted, startup)
    ).not.toThrow()
    expect(() =>
      assertDesktopClientAssetManifestCovers(
        manifestText,
        [...emitted, '/assets/missing-12345678.js'],
        startup
      )
    ).toThrow(/missing 1 emitted hashed asset/)
    expect(() =>
      assertDesktopClientAssetManifestCovers(manifestText, emitted, [
        ...startup,
        '/assets/gone-12345678.js',
      ])
    ).toThrow(/missing 1 startup chunk/)
    expect(() => assertDesktopClientAssetManifestCovers('{}', emitted, startup)).toThrow(
      /missing or invalid/
    )
  })
})
