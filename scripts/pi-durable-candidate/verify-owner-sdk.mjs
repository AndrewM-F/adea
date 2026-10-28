/** Verify the actual Adea SDK port against local CP candidate packs, without changing pins. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestPath = process.argv[2] && resolve(process.argv[2])
const expectedHead = process.argv[3]
if (!manifestPath || !/^[a-f0-9]{40}$/.test(expectedHead ?? ''))
  throw new Error('Candidate manifest and independently verified head are required')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
if (
  manifest.schemaVersion !== 'pi-durable-candidate-artifacts/v1' ||
  manifest.dirty !== false ||
  manifest.head !== expectedHead
)
  throw new Error('A clean CP candidate manifest is required')
const names = ['@adea-ai/sdk', '@adea-ai/contracts', '@adea-ai/runtime-sdk']
const dependencies = {}
for (const name of names) {
  const entries = manifest.artifacts.filter((item) => item.name === name)
  if (entries.length !== 1) throw new Error(`Expected one ${name} artifact`)
  const item = entries[0]
  if (typeof item.archive !== 'string' || item.archive !== item.archive.split(/[\\/]/).pop())
    throw new Error('Invalid artifact name')
  const path = join(dirname(manifestPath), item.archive)
  const digest = createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
  if (digest !== item.sha256) throw new Error(`Candidate digest mismatch: ${name}`)
  dependencies[name] = `file:${path}`
}
const directory = await mkdtemp(join(tmpdir(), 'adea-owner-sdk-'))
try {
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies,
      overrides: dependencies,
    })
  )
  execFileSync('bun', ['install', '--ignore-scripts'], { cwd: directory, stdio: 'pipe' })
  const server = resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/web/src/server')
  for (const name of [
    'lead-turn-sdk-port',
    'control-plane-client',
    'control-plane-sdk',
    'control-plane-credential',
    'lead-runtime-refusal',
    'model-selection-readiness',
  ])
    await cp(join(server, `${name}.ts`), join(directory, `${name}.ts`))
  await writeFile(
    join(directory, 'verify.ts'),
    `
import { installedLeadSdkPort } from './lead-turn-sdk-port'
if (!installedLeadSdkPort.supported || !installedLeadSdkPort.childTargetSupported ||
    !installedLeadSdkPort.childRemoteSessionSupported || !installedLeadSdkPort.childRemoteOwnerSupported)
  throw new Error('Candidate SDK does not activate the actual owner port')
console.log('actual Adea owner port supports candidate contract 3.3')
`
  )
  const result = execFileSync('bun', ['run', 'verify.ts'], { cwd: directory, encoding: 'utf8' })
  assert.match(result, /actual Adea owner port supports candidate contract 3\.3/)
  console.log(
    JSON.stringify({
      head: manifest.head,
      sourceDigest: manifest.sourceDigest,
      result: result.trim(),
      qualification: 'local candidate only',
    })
  )
} finally {
  await rm(directory, { recursive: true, force: true })
}
