import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tar from 'tar'
import { managedPiChecksums, managedPiOfflineReads } from '../scripts/update-managed-pi.mjs'
import { WINDOWS_ZIP } from './fixtures/managed-pi-zips.mjs'

const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'windows-x64']
const asset = (target) => `pi-${target}.${target.startsWith('windows-') ? 'zip' : 'tar.gz'}`
test('a Pi pin update replaces only its exact release URLs in offline qualification', () => {
  const previous = {
    offlineExpectedReads: [
      'https://adea.dev/releases/adea/channels/stable.json',
      ...targets.map(
        (target) => `https://github.com/earendil-works/pi/releases/download/v1.5.1/${asset(target)}`
      ),
    ],
  }
  const pin = {
    targets: Object.fromEntries(
      targets.map((target) => [
        target,
        {
          url: `https://github.com/earendil-works/pi/releases/download/v1.5.2/${asset(target)}`,
        },
      ])
    ),
  }
  const next = managedPiOfflineReads(previous, pin)
  assert.deepEqual(next.offlineExpectedReads, [
    previous.offlineExpectedReads[0],
    ...targets.map((target) => pin.targets[target].url),
  ])
  assert.deepEqual(managedPiOfflineReads(next, pin), next)
  assert.notDeepEqual(previous, next)
})
for (const scenario of ['valid', 'corrupt', 'missing', 'version']) {
  test(`managed Pi updater ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-update-test-'))
    try {
      await mkdir(join(root, 'pi'))
      await writeFile(join(root, 'pi', 'pi'), 'not executable: inspection must never launch this')
      await writeFile(
        join(root, 'pi', 'package.json'),
        JSON.stringify({ version: scenario === 'version' ? '1.5.1' : '1.5.2' })
      )
      const archive = join(root, 'fixture.tgz')
      await tar.c({ file: archive, cwd: root, gzip: true }, ['pi'])
      const bytes = await readFile(archive)
      const digest = createHash('sha256').update(bytes).digest('hex')
      const windowsDigest = createHash('sha256').update(WINDOWS_ZIP).digest('hex')
      const pin = {
        version: '1.5.2',
        targets: Object.fromEntries(targets.map((target) => [target, {}])),
      }
      const original = structuredClone(pin)
      const calls = []
      const fetchImpl = async (url) => {
        calls.push(url)
        assert.ok(url.startsWith('https://github.com/earendil-works/pi/releases/download/v1.5.2/'))
        if (url.endsWith('/SHA256SUMS'))
          return new Response(
            targets
              .slice(scenario === 'missing' ? 1 : 0)
              .map(
                (target) =>
                  `${target.startsWith('windows-') ? windowsDigest : digest}  ${asset(target)}`
              )
              .join('\n')
          )
        return new Response(
          scenario === 'corrupt' ? 'corrupt' : url.endsWith('.zip') ? WINDOWS_ZIP : bytes
        )
      }
      if (scenario === 'valid') {
        const next = await managedPiChecksums(pin, fetchImpl)
        assert.equal(calls.length, 6)
        for (const target of targets) {
          assert.equal(
            next.targets[target].sha256,
            target.startsWith('windows-') ? windowsDigest : digest
          )
          assert.match(next.targets[target].manifestSha256, /^[a-f0-9]{64}$/)
        }
      } else await assert.rejects(managedPiChecksums(pin, fetchImpl))
      assert.deepEqual(pin, original)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
