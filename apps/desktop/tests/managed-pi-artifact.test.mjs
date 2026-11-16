import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, mkdir, writeFile, readFile, symlink, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tar from 'tar'
import { stageManagedPiBundle } from '../scripts/stage-managed-pi.mjs'
import {
  stageManagedPi,
  managedPiFileManifest,
  verifyManagedPiTree,
  probeManagedPiVersion,
} from '../scripts/managed-pi-artifact.mjs'

import {
  WINDOWS_ZIP,
  UNSAFE_WINDOWS_ZIP,
  RESERVED_WINDOWS_ZIP,
  CASE_COLLISION_WINDOWS_ZIP,
  PARENT_CASE_WINDOWS_ZIP,
} from './fixtures/managed-pi-zips.mjs'

const overexpandedZip = Buffer.from(WINDOWS_ZIP)
overexpandedZip.writeUInt32LE(
  512 * 1024 * 1024 + 1,
  overexpandedZip.indexOf('504b0102', 0, 'hex') + 24
)
const symlinkZip = Buffer.from(WINDOWS_ZIP)
symlinkZip.writeUInt32LE((0o120777 << 16) >>> 0, symlinkZip.indexOf('504b0102', 0, 'hex') + 38)
const reparseZip = Buffer.from(WINDOWS_ZIP)
reparseZip.writeUInt32LE(0x400, reparseZip.indexOf('504b0102', 0, 'hex') + 38)

for (const [name, bytes] of [
  ['valid', WINDOWS_ZIP],
  ['traversal', UNSAFE_WINDOWS_ZIP],
  ['reserved name', RESERVED_WINDOWS_ZIP],
  ['case collision', CASE_COLLISION_WINDOWS_ZIP],
  ['parent case collision', PARENT_CASE_WINDOWS_ZIP],
  ['symlink', symlinkZip],
  ['reparse point', reparseZip],
  ['expansion limit', overexpandedZip],
]) {
  test(`Windows ZIP installation ${name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-windows-zip-'))
    try {
      const archive = join(root, 'payload.zip')
      await writeFile(archive, bytes)
      const input = {
        archive,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        version: '1.5.2',
        destination: join(root, 'installed'),
        format: 'zip',
        probeVersion: async () => '1.5.2',
      }
      if (name === 'valid') {
        await stageManagedPi(input)
        assert.equal(await readFile(join(root, 'installed', 'pi.exe'), 'utf8'), 'stub')
      } else {
        await assert.rejects(stageManagedPi(input))
        assert.ok(!(await readdir(root)).includes('escape'))
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('Windows staging does not fetch or ship the unqualified pinned ZIP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-windows-stage-'))
  try {
    const bytes = Buffer.from('test archive bytes')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const pinDir = join(root, 'src/dev-runtime/harness')
    await mkdir(pinDir, { recursive: true })
    await writeFile(
      join(pinDir, 'managed-pi-pin.json'),
      JSON.stringify({
        version: '1.5.2',
        targets: { 'windows-x64': { sha256, url: 'https://example.test/pi.zip' } },
      })
    )
    let fetched = false
    const staged = await stageManagedPiBundle({
      shellRoot: root,
      target: 'windows-x64',
      fetchImpl: async () => {
        fetched = true
        return new Response(bytes)
      },
    })
    assert.equal(staged, null)
    assert.equal(fetched, false)
    assert.deepEqual(await readdir(join(root, 'build/managed-pi')), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const scenario of ['valid', 'digest', 'symlink', 'version', 'probe']) {
  test(scenario, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-staging-test-'))
    try {
      await mkdir(join(root, 'pi'))
      await writeFile(join(root, 'pi', 'pi'), 'fixture')
      await writeFile(join(root, 'pi', 'package.json'), JSON.stringify({ version: '1.5.2' }))
      if (scenario === 'symlink') await symlink('/etc/passwd', join(root, 'pi', 'escape'))
      const archive = join(root, 'payload.tgz')
      await tar.c({ file: archive, cwd: root, gzip: true }, ['pi'])
      const sha256 = createHash('sha256')
        .update(await readFile(archive))
        .digest('hex')
      const destination = join(root, 'installed')
      const run = () =>
        stageManagedPi({
          archive,
          sha256: scenario === 'digest' ? '0'.repeat(64) : sha256,
          version: scenario === 'version' ? '1.5.1' : '1.5.2',
          destination,
          probeVersion: async () => (scenario === 'probe' ? 'wrong' : '1.5.2'),
        })
      if (scenario === 'valid') {
        assert.equal((await run()).version, '1.5.2')
        assert.equal(await readFile(join(destination, 'pi'), 'utf8'), 'fixture')
      } else {
        await assert.rejects(run)
        assert.ok(!(await readdir(root)).includes('installed'))
        assert.ok(!(await readdir(root)).some((x) => x.startsWith('.managed-pi-')))
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('resource drift and unexpected files invalidate the installed tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-staging-drift-'))
  try {
    await mkdir(join(root, 'pi'))
    await writeFile(join(root, 'pi', 'pi'), 'fixture')
    await writeFile(join(root, 'pi', 'package.json'), JSON.stringify({ version: '1.5.2' }))
    await writeFile(join(root, 'pi', 'resource'), 'original')
    const archive = join(root, 'payload.tgz')
    await tar.c({ file: archive, cwd: root, gzip: true }, ['pi'])
    const sha256 = createHash('sha256')
      .update(await readFile(archive))
      .digest('hex')
    const destination = join(root, 'installed')
    await stageManagedPi({
      archive,
      sha256,
      version: '1.5.2',
      destination,
      probeVersion: async () => '1.5.2',
    })
    const manifest = await readFile(join(destination, 'payload-manifest.json'))
    const manifestSha256 = createHash('sha256').update(manifest).digest('hex')
    assert.equal(await verifyManagedPiTree(destination, manifestSha256), true)
    await writeFile(join(destination, 'resource'), 'changed')
    assert.equal(await verifyManagedPiTree(destination, manifestSha256), false)
    await writeFile(join(destination, 'resource'), 'original')
    await writeFile(join(destination, 'unexpected'), 'extra')
    assert.equal(await verifyManagedPiTree(destination, manifestSha256), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const mutation of ['contents', 'missing', 'extra', 'symlink', 'mode']) {
  test(`resource verification rejects ${mutation} drift`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-drift-test-'))
    try {
      const file = join(root, 'resource.json')
      await writeFile(file, 'original', { mode: 0o600 })
      const expected = createHash('sha256')
        .update(await managedPiFileManifest(root))
        .digest('hex')
      assert.equal(await verifyManagedPiTree(root, expected), true)
      if (mutation === 'contents') await writeFile(file, 'modified')
      if (mutation === 'missing') await rm(file)
      if (mutation === 'extra') await writeFile(join(root, 'unexpected'), 'extra')
      if (mutation === 'symlink') {
        await rm(file)
        await symlink('/etc/passwd', file)
      }
      if (mutation === 'mode') await chmod(file, 0o700)
      assert.equal(await verifyManagedPiTree(root, expected), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a failed replacement leaves an existing installation intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-staging-existing-'))
  try {
    await mkdir(join(root, 'pi'))
    await writeFile(join(root, 'pi', 'pi'), 'new')
    await writeFile(join(root, 'pi', 'package.json'), JSON.stringify({ version: '1.5.2' }))
    const archive = join(root, 'payload.tgz')
    await tar.c({ file: archive, cwd: root, gzip: true }, ['pi'])
    const sha256 = createHash('sha256')
      .update(await readFile(archive))
      .digest('hex')
    const destination = join(root, 'installed')
    await mkdir(destination)
    await writeFile(join(destination, 'pi'), 'previous')
    await assert.rejects(
      stageManagedPi({
        archive,
        sha256,
        version: '1.5.2',
        destination,
        probeVersion: async () => '1.5.2',
      }),
      /Destination already exists/
    )
    assert.equal(await readFile(join(destination, 'pi'), 'utf8'), 'previous')
    assert.ok(!(await readdir(root)).some((name) => name.startsWith('.managed-pi-')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'the real version probe terminates a stalled executable',
  { timeout: 15_000, skip: process.platform === 'win32' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-probe-deadline-'))
    try {
      const executable = join(root, 'pi')
      await writeFile(executable, '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 })
      const started = Date.now()
      await assert.rejects(
        probeManagedPiVersion(executable),
        (error) => error.killed === true || error.signal === 'SIGTERM'
      )
      assert.ok(Date.now() - started >= 9_000)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
