import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { main, metadataProblems, stageRecipe } from './flatpak-recipe.ts'

const root = resolve(import.meta.dir, '../..')
const script = join(root, 'scripts/release/flatpak-repository.sh')
const rolloutPath = join(root, 'apps/desktop/release-policy/channel-rollout.json')
type Row = { id: string; keyFingerprint: string | null; install: string; repository: string }
const rollout = () => JSON.parse(readFileSync(rolloutPath, 'utf8')) as { channels: Row[] }

const run = (env: Record<string, string>, args: string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'flatpak-repository-'))
  const out = join(dir, 'out')
  const result = spawnSync('bash', [script, out, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, ...env },
  })
  return { ...result, wrote: existsSync(out) }
}

const TAG = 'v1.2.3'
const staged = async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'flatpak-recipe-')), 'recipe')
  const asset = { name: `Adea-${TAG}-linux-x64.tar.zst`, size: 9, sha256: 'a'.repeat(64) }
  const release = { tag: TAG, publishedAt: '2026-12-29T19:50:08Z', assets: [asset] }
  await stageRecipe(release, dir, 'https://adea.dev/releases/adea/', TAG)
  expect(readFileSync(join(dir, 'dev.adea.desktop.metainfo.xml'), 'utf8')).toContain(
    '<release version="1.2.3" date="2026-12-29"/>'
  )
  return JSON.parse(readFileSync(join(dir, 'dev.adea.desktop.json'), 'utf8'))
}

/** What Flatpak writes into a package built from the recipe. */
const METADATA = `[Application]
name=dev.adea.desktop
runtime=org.gnome.Platform/x86_64/50
sdk=org.gnome.Sdk/x86_64/50
command=adea

[Context]
shared=network;ipc;
sockets=x11;wayland;pulseaudio;
devices=dri;
filesystems=host;

[Session Bus Policy]
org.freedesktop.Flatpak=talk
org.freedesktop.Notifications=talk
org.freedesktop.secrets=talk

[Environment]
ADEA_LINUX_PACKAGE_FORMAT=flatpak

[Extension dev.adea.desktop.Debug]
directory=lib/debug
autodelete=true
no-autodownload=true

[Build]
built-extensions=dev.adea.desktop.Debug;
`

test('without the packaging key nothing is staged and the job succeeds', () => {
  const result = run({})
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('skipped: ADEA_PACKAGING_GPG_KEY_B64 is not set')
  expect(result.wrote).toBe(false)
})

test('the channel must pin the packaging key, and an unknown option is refused', () => {
  const policy = rollout()
  policy.channels.find((row) => row.id === 'flatpak')!.keyFingerprint = null
  const path = join(mkdtempSync(join(tmpdir(), 'flatpak-policy-')), 'rollout.json')
  writeFileSync(path, JSON.stringify(policy))
  const key = { ADEA_PACKAGING_GPG_KEY_B64: 'bm90IGEga2V5' }
  const unpinned = run({ ...key, ADEA_FEEDS_ROLLOUT: path })
  expect(unpinned.status).toBe(1)
  expect(unpinned.stdout).toContain('refusing: the rollout policy does not pin the packaging key')
  expect(unpinned.wrote).toBe(false)
  expect(run(key, ['--publish', 'yes']).status).toBe(2)
  expect(run(key, ['--feed', 'http://example.com']).status).toBe(2)
})

test('only a live channel may publish, whatever the job allows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flatpak-live-'))
  for (const name of ['aws', 'curl', 'flatpak', 'gpg', 'ostree', 'tar', 'zstd']) {
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 1\n')
    chmodSync(join(dir, name), 0o755)
  }
  const reached = (state: string, publish: string) => {
    const policy = rollout()
    Object.assign(
      policy.channels.find((row) => row.id === 'flatpak')!,
      { state }
    )
    const path = join(dir, `${state}.json`)
    writeFileSync(path, JSON.stringify(policy))
    return run({
      PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
      ADEA_PACKAGING_GPG_KEY_B64: 'bm90IGEga2V5',
      ADEA_FEEDS_ROLLOUT: path,
      ADEA_CHANNELS_PUBLISH: publish,
    }).stdout
  }
  expect(reached('live', '1')).toContain('a live repository needs CLOUDFLARE_ACCOUNT_ID')
  // The job sets the variable for all its repositories: these go on to check the key, and their
  // run ends without the upload that only the first one does.
  for (const [state, publish] of [
    ['staged', '1'],
    ['deferred', '1'],
    ['live', ''],
  ] as const)
    expect(reached(state, publish)).toContain('refusing: the packaging key is unreadable')
  const text = readFileSync(script, 'utf8')
  const gate = text.lastIndexOf('if [ -n "$live" ]; then')
  expect(text.indexOf('  publish_objects\n')).toBeGreaterThan(gate)
  expect(text.match(/^ *upload content$/gm)).toHaveLength(1)
  expect(text.indexOf('  upload content\n')).toBeGreaterThan(gate)
})

test('the channel is signed with the key of the other Linux repositories and names our address', () => {
  const { channels } = rollout()
  const flatpak = channels.find((row) => row.id === 'flatpak')!
  expect(flatpak.keyFingerprint).toBe(channels.find((row) => row.id === 'apt')!.keyFingerprint)
  expect(flatpak.install).toContain(`${flatpak.repository}dev.adea.desktop.flatpakref`)
  expect(readFileSync(script, 'utf8')).toContain(`base=${flatpak.repository.slice(0, -1)}\n`)
})

test("the recipe keeps the release's own programs as they were published", async () => {
  const modules = (await staged()).modules as { name: string; 'build-options'?: object }[]
  expect(modules.at(-1)).toMatchObject({
    name: 'adea',
    'build-options': { 'no-debuginfo': true },
  })
  await expect(
    stageRecipe({ tag: 'v1.2.4', assets: [] }, '/nowhere', 'https://x/', TAG)
  ).rejects.toThrow('release.json does not describe v1.2.3')
})

test("a package is accepted only with exactly the recipe's permissions", async () => {
  const manifest = await staged()
  expect(metadataProblems(manifest, METADATA)).toEqual([])
  expect(metadataProblems(manifest, METADATA.replace('x11;', 'x11;session-bus;'))).toHaveLength(2)
  expect(metadataProblems(manifest, METADATA.replace('command=adea', 'command=sh'))).toHaveLength(2)
  expect(
    metadataProblems(manifest, `${METADATA}\n[System Bus Policy]\norg.freedesktop.login1=talk\n`)
  ).toEqual(['unexpected: [System Bus Policy] org.freedesktop.login1=talk'])
  expect(
    metadataProblems(manifest, METADATA.replace('org.freedesktop.secrets=talk\n', ''))
  ).toEqual(['missing: [Session Bus Policy] org.freedesktop.secrets=talk'])
  manifest['finish-args'].push('--persist=.')
  expect(() => metadataProblems(manifest, METADATA)).toThrow('unknown permission')
})

test('without a token there is no hosted package to fetch', async () => {
  const token = process.env.WINGET_GITHUB_TOKEN
  delete process.env.WINGET_GITHUB_TOKEN
  try {
    expect(await main(['fetch', TAG, '/nowhere'])).toBe(44)
    await expect(main(['fetch', '1.2.3', '/nowhere'])).rejects.toThrow('Not a release tag')
  } finally {
    if (token !== undefined) process.env.WINGET_GITHUB_TOKEN = token
  }
})
