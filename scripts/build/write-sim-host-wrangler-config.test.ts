import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  createSimHostDeploymentConfig,
  SIM_APP_WORKER,
  SIM_AUTHORITY_ENTRYPOINT,
  SIM_HOST_BUCKET,
  SIM_HOST_ORIGIN,
  SIM_HOST_WORKER,
  SIM_NATIVE_SHELL_ORIGIN,
  SIM_PARENT_ORIGIN,
  writeSimHostDeploymentConfig,
} from './write-sim-host-wrangler-config.ts'

const valid = {
  CLOUDFLARE_ACCOUNT_ID: 'aa2dc82d7e02aff12b77800a8201df3f',
  SIM_EXPORT_PREFIX: 'agent-sim/0123abcd',
}

test('generates the frame Worker with private R2, the authority binding, and no database', () => {
  const config = createSimHostDeploymentConfig(valid)
  assert.equal(config.name, SIM_HOST_WORKER)
  assert.equal(config.workers_dev, true)
  assert.equal(config.preview_urls, false)
  assert.equal(config.vars.SIM_ORIGIN, SIM_HOST_ORIGIN)
  assert.deepEqual(config.r2_buckets, [{ binding: 'SIM_EXPORT', bucket_name: SIM_HOST_BUCKET }])
  assert.deepEqual(config.services, [
    { binding: 'SIM_AUTHORITY', service: SIM_APP_WORKER, entrypoint: SIM_AUTHORITY_ENTRYPOINT },
  ])
  for (const absent of [
    'hyperdrive',
    'd1_databases',
    'durable_objects',
    'kv_namespaces',
    'routes',
  ]) {
    assert.equal(absent in config, false, `${absent} must not be configured`)
  }
  assert.equal(
    config.vars.SIM_PARENT_ORIGINS,
    [SIM_PARENT_ORIGIN, SIM_NATIVE_SHELL_ORIGIN].join(',')
  )
  assert.equal(config.vars.SIM_NATIVE_SHELL_ORIGIN, SIM_NATIVE_SHELL_ORIGIN)
  assert.equal(config.vars.SIM_EXPORT_PREFIX, valid.SIM_EXPORT_PREFIX)
  // Nothing in the generated config is a credential.
  assert.doesNotMatch(JSON.stringify(config), /postgres|secret|token|password/i)
})

test('requires an explicit Cloudflare account and export prefix', () => {
  for (const name of Object.keys(valid)) {
    const environment: Record<string, string> = { ...valid }
    delete environment[name]
    assert.throws(
      () => createSimHostDeploymentConfig(environment),
      new RegExp(`${name} is required`)
    )
  }
})

test('rejects a malformed account and unsafe or root export prefixes', () => {
  assert.throws(() => createSimHostDeploymentConfig({ ...valid, CLOUDFLARE_ACCOUNT_ID: 'x' }))
  for (const prefix of ['/', 'agent-sim/', '../other', 'agent-sim/%2fother']) {
    assert.throws(() => createSimHostDeploymentConfig({ ...valid, SIM_EXPORT_PREFIX: prefix }))
  }
})

test('writes only the generated deployment config', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sim-host-config-'))
  try {
    const output = join(directory, 'wrangler.json')
    const result = await writeSimHostDeploymentConfig(valid, output)
    const parsed: unknown = JSON.parse(await readFile(output, 'utf8'))
    assert.equal(result.origin, SIM_HOST_ORIGIN)
    assert.deepEqual(parsed, createSimHostDeploymentConfig(valid))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
