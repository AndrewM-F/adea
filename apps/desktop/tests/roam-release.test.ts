import assert from 'node:assert/strict'
import { posix, win32 } from 'node:path'
import { test } from 'bun:test'
import { probeRoamRelease } from '../shell/src/pi-device/roam-release.ts'

const manifest = { format: 2, build: '202612220000', sha: 'a'.repeat(40), node: 'v26.15.1' }
const packageMetadata = { name: '@earendil-works/pi-roam', version: '1.11.0' }

for (const platform of ['darwin', 'linux', 'win32'] as const) {
  test(`reads the upstream ${platform} release without starting a Pi`, async () => {
    const path = platform === 'win32' ? win32 : posix
    const releaseRoot = platform === 'win32' ? 'C:\\Roam Release' : '/opt/Roam Release'
    const instanceRoot = path.join(releaseRoot, 'isolated probe')
    const node = path.join(releaseRoot, 'node', 'bin', platform === 'win32' ? 'node.exe' : 'node')
    const cli = path.join(
      releaseRoot,
      'node_modules',
      '@earendil-works',
      'pi-roam',
      'dist',
      'pi-roam.js'
    )
    const commands: (readonly string[])[] = []
    const answers = [
      manifest.node,
      packageMetadata.version,
      JSON.stringify({
        config: instanceRoot,
        data: instanceRoot,
        state: instanceRoot,
        plugins: [path.join(instanceRoot, 'plugins')],
        cache: path.join(instanceRoot, 'cache'),
        log: path.join(instanceRoot, 'logs', 'server.log'),
        sources: path.join(instanceRoot, 'plugin-sources'),
        copies: path.join(instanceRoot, 'plugin-copies'),
      }),
    ]
    const receipt = await probeRoamRelease(
      { platform, releaseRoot, instanceRoot, manifest, packageMetadata },
      async (argv) => {
        commands.push(argv)
        return { exitCode: 0, stdout: answers.shift() ?? '' }
      }
    )
    assert.deepEqual(commands, [
      [node, '--version'],
      [node, cli, '--version'],
      [node, cli, 'paths', '--dir', instanceRoot, '--json'],
    ])
    assert.deepEqual(receipt, {
      build: manifest.build,
      sha: manifest.sha,
      node: manifest.node,
      roam: packageMetadata.version,
      isolatedPaths: true,
    })
  })
}

const input = {
  platform: 'linux',
  releaseRoot: '/release',
  instanceRoot: '/isolated',
  manifest,
  packageMetadata,
} as const

test('refuses unsupported release metadata before any process runs', async () => {
  await assert.rejects(
    probeRoamRelease({ ...input, manifest: { ...manifest, format: 1 } }, async () => {
      assert.fail('unexpected command')
    }),
    /unsupported Roam release metadata/
  )
})

test('refuses a Node version different from the manifest', async () => {
  let commands = 0
  await assert.rejects(
    probeRoamRelease(input, async () => {
      commands += 1
      return { exitCode: 0, stdout: 'v24.0.0' }
    }),
    /Node version mismatch/
  )
  assert.equal(commands, 1)
})

test('refuses incomplete command output', async () => {
  await assert.rejects(
    probeRoamRelease(input, async () => ({ exitCode: 1, stdout: manifest.node })),
    /probe failed/
  )
})

test('refuses a Roam CLI with a different installed version', async () => {
  const answers = [manifest.node, '1.10.0']
  await assert.rejects(
    probeRoamRelease(input, async () => ({ exitCode: 0, stdout: answers.shift() ?? '' })),
    /CLI version mismatch/
  )
})

test('refuses a shared or default Pi path', async () => {
  const answers = [
    manifest.node,
    packageMetadata.version,
    JSON.stringify({ data: '/home/user/.pi/default', plugins: ['/home/user/.config/pi/plugins'] }),
  ]
  await assert.rejects(
    probeRoamRelease(input, async () => ({ exitCode: 0, stdout: answers.shift() ?? '' })),
    /did not resolve isolated instance paths/
  )
})
