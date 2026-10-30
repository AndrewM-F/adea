import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  createSimHostDeploymentConfig,
  SIM_REHEARSAL_BUCKET,
  SIM_REHEARSAL_ORIGIN,
  SIM_REHEARSAL_NATIVE_SHELL_ORIGIN,
  SIM_REHEARSAL_WORKER,
  writeSimHostDeploymentConfig,
} from './write-sim-host-wrangler-config.mjs'

const valid = {
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_REHEARSAL_HYPERDRIVE_ID: '9a8c286d8b374a8c83cf05534195a53a',
  SIM_REHEARSAL_PARENT_ORIGINS: 'https://sim-rehearsal.example.test',
  SIM_REHEARSAL_EXPORT_PREFIX: 'agent-sim/rehearsal-7d',
}

test('generates an isolated worker with private R2 and Hyperdrive bindings and no route', () => {
  const config = createSimHostDeploymentConfig(valid)
  assert.equal(config.name, SIM_REHEARSAL_WORKER)
  assert.equal(config.workers_dev, true)
  assert.equal(config.preview_urls, false)
  assert.equal(config.vars.SIM_ORIGIN, SIM_REHEARSAL_ORIGIN)
  assert.deepEqual(config.r2_buckets, [
    { binding: 'SIM_EXPORT', bucket_name: SIM_REHEARSAL_BUCKET },
  ])
  assert.deepEqual(config.hyperdrive, [
    { binding: 'SIM_DATABASE', id: valid.SIM_REHEARSAL_HYPERDRIVE_ID },
  ])
  assert.equal('routes' in config, false)
  assert.equal(
    config.vars.SIM_PARENT_ORIGINS,
    [valid.SIM_REHEARSAL_PARENT_ORIGINS, SIM_REHEARSAL_NATIVE_SHELL_ORIGIN].join(',')
  )
  assert.equal(config.vars.SIM_NATIVE_SHELL_ORIGIN, SIM_REHEARSAL_NATIVE_SHELL_ORIGIN)
  assert.equal(config.vars.SIM_EXPORT_PREFIX, valid.SIM_REHEARSAL_EXPORT_PREFIX)
})

test('requires explicit Cloudflare, isolated database, embedding origin and export prefix inputs', () => {
  for (const name of Object.keys(valid)) {
    const environment = { ...valid }
    delete environment[name]
    assert.throws(
      () => createSimHostDeploymentConfig(environment),
      new RegExp(`${name} is required`)
    )
  }
})

test('rejects production, non-HTTPS, non-origin, duplicate and wildcard parent origins', () => {
  for (const parentOrigins of [
    'https://octy.ink',
    'https://preview.octy.ink',
    'https://adea.dev',
    'https://preview.adea.dev',
    'http://sim-rehearsal.example.test',
    'https://sim-rehearsal.example.test/path',
    'https://sim-rehearsal.example.test,https://sim-rehearsal.example.test',
    'https://sim-rehearsal.example.test,https://second-sim.example.test',
    '*',
  ]) {
    assert.throws(() =>
      createSimHostDeploymentConfig({ ...valid, SIM_REHEARSAL_PARENT_ORIGINS: parentOrigins })
    )
  }
})

test('rejects malformed binding IDs and unsafe/root export prefixes', () => {
  assert.throws(() =>
    createSimHostDeploymentConfig({ ...valid, SIM_REHEARSAL_HYPERDRIVE_ID: 'not-an-id' })
  )
  for (const prefix of ['', '/', 'agent-sim/', '../other', 'agent-sim/%2fother']) {
    assert.throws(() =>
      createSimHostDeploymentConfig({ ...valid, SIM_REHEARSAL_EXPORT_PREFIX: prefix })
    )
  }
})

test('writes only the generated non-secret deployment config', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sim-host-config-'))
  try {
    const output = join(directory, 'wrangler.json')
    const result = await writeSimHostDeploymentConfig(valid, output)
    const parsed = JSON.parse(await readFile(output, 'utf8'))
    assert.equal(result.origin, SIM_REHEARSAL_ORIGIN)
    assert.equal(parsed.vars.SIM_ORIGIN, SIM_REHEARSAL_ORIGIN)
    assert.equal(parsed.hyperdrive[0].id, valid.SIM_REHEARSAL_HYPERDRIVE_ID)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
