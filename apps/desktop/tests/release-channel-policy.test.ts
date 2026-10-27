import { afterEach, expect, test } from 'bun:test'
import { createUpdateManager, resolveChannelFeedUrl } from '../shell/src/updates'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})
const dev = 'v2099.1.1-dev.9'
function release(tag: string, prerelease = false, body = '') {
  return {
    tag_name: tag,
    prerelease,
    draft: false,
    body,
    assets: [{ name: 'latest.json' }, { name: `Adea-${tag}-macos-arm64.app.tar.zst` }],
  }
}
function manager() {
  return createUpdateManager({
    appVersion: '0.104.0',
    dataDir: '/tmp/adea-release-channel-policy',
    channel: () => 'stable',
  })
}
test('stable fallback rejects a higher dev artifact after its prerelease flag is cleared', async () => {
  globalThis.fetch = (async (url) =>
    String(url).includes('latest.json')
      ? new Response('', { status: 404 })
      : Response.json(release(dev))) as typeof fetch
  expect((await manager().check()).available_version).toBeNull()
})
test('stable signed-feed discovery rejects dev even when the API also calls it stable', async () => {
  globalThis.fetch = (async (url) =>
    String(url).includes('latest.json')
      ? Response.json({
          version: dev.slice(1),
          platform: process.platform,
          arch: process.arch,
          url: `https://github.com/adea-ai/adea/releases/download/${dev}/Adea-${dev}-macos-arm64.app.tar.zst`,
          sha256: 'a'.repeat(64),
          signature: 'fixture',
        })
      : Response.json(release(dev))) as typeof fetch
  expect((await manager().check()).available_version).toBeNull()
})
test('dev discovery still works after metadata cleanup clears its prerelease flag', async () => {
  expect(
    await resolveChannelFeedUrl('dev', (async () => Response.json([release(dev)])) as typeof fetch)
  ).toContain(`/${dev}/latest.json`)
})
test('calendar daily is not stable just because its prerelease flag was cleared', async () => {
  globalThis.fetch = (async (url) =>
    String(url).includes('latest.json')
      ? new Response('', { status: 404 })
      : Response.json(release('v2099.1.1', false, 'adea-channel:daily'))) as typeof fetch
  expect((await manager().check()).available_version).toBeNull()
})
test('incomplete dev stays ineligible after metadata cleanup', async () => {
  const incomplete = { ...release(dev), assets: [{ name: 'latest.json' }] }
  await expect(
    resolveChannelFeedUrl('dev', (async () => Response.json([incomplete])) as typeof fetch)
  ).rejects.toThrow('no dev release')
})

test('qualified calendar Latest remains available, and mismatched Latest stays ineligible', async () => {
  const tag = 'v2099.1.1'
  const manifest = {
    version: tag.slice(1),
    platform: process.platform,
    arch: process.arch,
    url: `https://github.com/adea-ai/adea/releases/download/${tag}/Adea-${tag}-macos-arm64.app.tar.zst`,
    sha256: 'a'.repeat(64),
    signature: 'fixture',
  }
  globalThis.fetch = (async (url) =>
    String(url).includes('latest.json')
      ? Response.json(manifest)
      : Response.json(
          release(tag, false, `adea-channel:daily\n<!-- adea-stable:v1 ${tag} -->`)
        )) as typeof fetch
  expect((await manager().check()).available_version).toBe(tag.slice(1))
  globalThis.fetch = (async (url) =>
    String(url).includes('latest.json')
      ? Response.json(manifest)
      : Response.json(release('v2099.1.2', true, 'adea-channel:daily'))) as typeof fetch
  expect((await manager().check()).available_version).toBeNull()
})
test('pre-release discovery keeps a cleaned daily and rejects a cleaned dev tag', async () => {
  const tag = 'v2099.1.1'
  const feed = await resolveChannelFeedUrl('pre-release', (async () =>
    Response.json([release(dev), release(tag, false, 'adea-channel:daily')])) as typeof fetch)
  expect(feed).toContain(`/${tag}/latest.json`)
})

test('a busy main branch cannot hide the daily behind the first page of dev releases', async () => {
  const tag = 'v2099.1.1'
  const calls: string[] = []
  const feed = await resolveChannelFeedUrl('pre-release', (async (url) => {
    calls.push(String(url))
    return Response.json(
      String(url).includes('page=2')
        ? [release(tag, false, 'adea-channel:daily')]
        : Array.from({ length: 30 }, (_, i) => release(`v2099.1.1-dev.${i + 1}`))
    )
  }) as typeof fetch)
  expect(feed).toContain(`/${tag}/latest.json`)
  expect(calls).toHaveLength(2)
})
