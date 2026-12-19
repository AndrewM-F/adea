import { expect, test } from 'bun:test'
import {
  mirrorPublish,
  type GithubAsset,
  type GithubRelease,
  type MirrorOptions,
} from './github-installer-publish.ts'

const tag = 'v1.2.3'
const source = 'a'.repeat(40)
const asset = { name: 'Adea-v1.2.3-windows-x64-Setup.exe', size: 8, sha256: '1'.repeat(64) }
const receipt = {
  file: 'receipt.json',
  asset: { name: 'Adea-v1.2.3-installer-receipt.json', size: 10, sha256: '2'.repeat(64) },
}
const sbom = {
  file: 'sbom.cdx.json',
  asset: { name: 'Adea-v1.2.3-sbom.cdx.json', size: 12, sha256: '3'.repeat(64) },
}

type PublicRelease = GithubRelease & { id: number; assets: GithubAsset[] }

function fixture(
  publicChange: (release: PublicRelease) => GithubRelease | null = (release) => release
): { events: string[]; options: MirrorOptions } {
  const events: string[] = []
  const stored: GithubAsset[] = []
  let row = {
    id: 8,
    tag_name: tag,
    draft: true,
    prerelease: true,
    body: '<!-- adea-gitlab-installer-mirror:' + source + ' -->',
  }
  return {
    events,
    options: {
      tag,
      source,
      assets: [asset],
      receipt,
      gh: async (method, path, body) => {
        events.push(method + ' ' + path)
        if (path === '/commits/' + tag) return { sha: source }
        if (path === '/git/ref/tags/' + tag) return { ref: 'refs/tags/' + tag }
        if (path.startsWith('/releases/tags/')) return row.draft ? null : row
        if (path.startsWith('/releases?')) return [row]
        if (path === '/releases/8/assets?per_page=100') return stored
        if (method !== 'PATCH' || path !== '/releases/8') throw new Error('unexpected request')
        expect(body).toMatchObject({
          name: tag,
          draft: false,
          prerelease: true,
          make_latest: 'false',
        })
        row = { ...row, ...(body as Partial<typeof row>) }
        return row
      },
      readPublic: async (path) => {
        events.push('public ' + path)
        return row.draft ? null : publicChange({ ...row, assets: [...stored] })
      },
      prepare: async (a) => a.name,
      upload: async (_id, a) => {
        events.push('upload ' + a.name)
        stored.push({ ...a, digest: 'sha256:' + a.sha256, state: 'uploaded' })
      },
    },
  }
}

test('verifies installers and the receipt in the anonymous release before reporting success', async () => {
  const f = fixture()
  await mirrorPublish(f.options)
  expect(f.events.slice(-2)).toEqual(['PATCH /releases/8', 'public /releases/tags/' + tag])
  f.events.length = 0
  await mirrorPublish(f.options)
  expect(f.events.at(-1)).toBe('public /releases/tags/' + tag)
  expect(f.events.some((event) => /^(POST|PATCH|upload)/.test(event))).toBe(false)
})

test('publishes and verifies the SBOM beside the installers', async () => {
  const f = fixture()
  await mirrorPublish({ ...f.options, sbom })
  expect(f.events).toContain('upload ' + sbom.asset.name)
  expect(f.events.slice(-2)).toEqual(['PATCH /releases/8', 'public /releases/tags/' + tag])
  // A second run finds every asset already present and uploads nothing.
  f.events.length = 0
  await mirrorPublish({ ...f.options, sbom })
  expect(f.events.some((event) => /^(POST|PATCH|upload)/.test(event))).toBe(false)
})

test('refuses an SBOM that does not carry the release tag', async () => {
  const f = fixture()
  await expect(
    mirrorPublish({
      ...f.options,
      sbom: { ...sbom, asset: { ...sbom.asset, name: 'sbom.cdx.json' } },
    })
  ).rejects.toThrow('Invalid SBOM asset')
})

test('fails for a hidden release, a different release ID, a missing receipt or changed public bytes', async () => {
  for (const change of [
    () => null,
    (r: PublicRelease) => ({ ...r, id: 10 }),
    (r: PublicRelease) => ({ ...r, assets: r.assets.slice(0, 1) }),
    (r: PublicRelease) => ({ ...r, assets: [{ ...r.assets[0], digest: 'wrong' }, r.assets[1]] }),
  ]) {
    const f = fixture(change)
    await expect(mirrorPublish(f.options)).rejects.toThrow()
    f.events.length = 0
    await expect(mirrorPublish(f.options)).rejects.toThrow()
    expect(f.events.some((event) => /^(POST|PATCH|upload)/.test(event))).toBe(false)
  }
})
