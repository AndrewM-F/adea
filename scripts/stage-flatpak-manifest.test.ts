import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stageFlatpakManifest } from './stage-flatpak-manifest'

const base = 'https://releases.example.test/adea/'
const tag = 'v1.2.3'
const asset = { name: 'Adea-v1.2.3-linux-x64.tar.zst', size: 42, sha256: 'a'.repeat(64) }
const files = [
  'adea-flatpak',
  'private-xwayland.c',
  'dev.adea.desktop.desktop',
  'install-ayatana-libraries',
  'libxcb-pathname-only.patch',
]

async function withRecipe(run: (recipe: string, target: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'adea-flatpak-stage-'))
  try {
    const recipe = join(root, 'recipe')
    await mkdir(recipe)
    await writeFile(join(recipe, 'modules.json'), JSON.stringify([{ name: 'fixture-dependency' }]))
    await Promise.all(files.map((file) => writeFile(join(recipe, file), file)))
    await run(recipe, join(root, 'staged'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('stages the exact asset, dependency modules, install recipe, and Daily release metadata', async () => {
  await withRecipe(async (recipe, target) => {
    await stageFlatpakManifest(target, recipe, base, tag, asset, {
      channel: 'daily',
      publishedAt: '2026-12-02T08:00:00.000Z',
    })
    const manifest = JSON.parse(await readFile(join(target, 'dev.adea.desktop.json'), 'utf8'))
    expect(manifest['app-id']).toBe('dev.adea.desktop')
    expect(manifest['finish-args']).toContain('--socket=wayland')
    expect(manifest.modules.map((module: { name: string }) => module.name)).toEqual([
      'fixture-dependency',
      'adea',
    ])
    expect(manifest.modules[1].sources[0]).toEqual({
      type: 'archive',
      url: `${base}${tag}/${asset.name}`,
      sha256: asset.sha256,
      'strip-components': 0,
    })
    for (const file of files) expect(await readFile(join(target, file), 'utf8')).toBe(file)
    expect(await readFile(join(target, 'dev.adea.desktop.metainfo.xml'), 'utf8')).toContain(
      '<release version="1.2.3" type="development" date="2026-12-02"/>'
    )
  })
})

test('omits Daily type and an invalid date for a stable recipe', async () => {
  await withRecipe(async (recipe, target) => {
    await stageFlatpakManifest(target, recipe, base, tag, asset, {
      channel: 'stable',
      publishedAt: 'not a date',
    })
    expect(await readFile(join(target, 'dev.adea.desktop.metainfo.xml'), 'utf8')).toContain(
      '<release version="1.2.3"/>'
    )
  })
})

test('rejects an invalid artifact, non-HTTPS release base, or non-array dependencies', async () => {
  await withRecipe(async (recipe, target) => {
    await expect(
      stageFlatpakManifest(target, recipe, base, tag, { ...asset, size: 0 })
    ).rejects.toThrow('Expected an exact Adea Linux x64 release asset')
    await expect(
      stageFlatpakManifest(target, recipe, 'http://releases.example.test/', tag, asset)
    ).rejects.toThrow('Expected an HTTPS release base')
    await writeFile(join(recipe, 'modules.json'), '{}')
    await expect(stageFlatpakManifest(target, recipe, base, tag, asset)).rejects.toThrow(
      'Expected Flatpak dependency modules'
    )
  })
})

test('removes a partially staged recipe if a required fixture cannot be copied', async () => {
  await withRecipe(async (recipe, target) => {
    await rm(join(recipe, 'private-xwayland.c'))
    await expect(stageFlatpakManifest(target, recipe, base, tag, asset)).rejects.toThrow()
    await expect(readFile(join(target, 'adea-flatpak'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
