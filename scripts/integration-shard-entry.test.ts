import { describe, expect, it } from 'bun:test'
import { configureIntegrationShard } from './integration-shard-entry.mjs'

describe('integration shard environment', () => {
  it('preserves manual unsharded and explicit invocations', () => {
    const env = { ADEA_INTEGRATION_SHARD: '1/2' }
    configureIntegrationShard(env)
    expect(env.ADEA_INTEGRATION_SHARD).toBe('1/2')
  })
  it('maps both isolated jobs to the existing inventory', () => {
    for (const index of ['1', '2']) {
      const env = { INTEGRATION_SHARD_INDEX: index, INTEGRATION_TOTAL_SHARDS: '2' }
      configureIntegrationShard(env)
      expect(env).toHaveProperty('ADEA_INTEGRATION_SHARD', `${index}/2`)
    }
  })
  it('rejects inherited targets and shared resource configuration for sharded runs', () => {
    for (const name of [
      'AUTH_DATABASE_URL',
      'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL',
      'DATABASE_URL',
      'DATABASE_URL_UNPOOLED',
      'DATABASE_MIGRATION_URL',
      'ADEA_POSTGRES_PORT',
      'ADEA_INTEGRATION_RUN_ID',
      'ADEA_INTEGRATION_RESOURCE_MODE',
    ]) {
      const env = {
        INTEGRATION_SHARD_INDEX: '1',
        INTEGRATION_TOTAL_SHARDS: '2',
        [name]: 'reusable',
      }
      expect(() => configureIntegrationShard(env)).toThrow()
    }
    const disposable = {
      INTEGRATION_SHARD_INDEX: '1',
      INTEGRATION_TOTAL_SHARDS: '2',
      ADEA_INTEGRATION_RESOURCE_MODE: 'disposable',
    }
    expect(() => configureIntegrationShard(disposable)).not.toThrow()
  })
  it('accepts per-job service databases only when the job opts in with every URL', () => {
    const urls = {
      MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL:
        'postgresql://postgres:capture@127.0.0.1:5433/postgres',
      DATABASE_URL: 'postgresql://agent_hq_local_app:agent_hq_local_app@postgres:5432/agent_hq',
      DATABASE_URL_UNPOOLED:
        'postgresql://agent_hq_local_app:agent_hq_local_app@postgres:5432/agent_hq',
      DATABASE_MIGRATION_URL:
        'postgresql://agent_hq_local_migration:agent_hq_local_migration@postgres:5432/agent_hq',
    }
    const shard = { INTEGRATION_SHARD_INDEX: '2', INTEGRATION_TOTAL_SHARDS: '2' }
    const env: Record<string, string> = {
      ...shard,
      ...urls,
      ADEA_INTEGRATION_SERVICE_DATABASE: '1',
    }
    configureIntegrationShard(env)
    expect(env.ADEA_INTEGRATION_SHARD).toBe('2/2')
    // Without the opt-in the same URLs are refused.
    expect(() => configureIntegrationShard({ ...shard, ...urls })).toThrow()
    // The opt-in needs every URL, and still refuses the other inherited inputs.
    expect(() =>
      configureIntegrationShard({
        ...shard,
        DATABASE_URL: urls.DATABASE_URL,
        ADEA_INTEGRATION_SERVICE_DATABASE: '1',
      })
    ).toThrow()
    for (const name of ['AUTH_DATABASE_URL', 'ADEA_POSTGRES_PORT', 'ADEA_INTEGRATION_RUN_ID']) {
      expect(() =>
        configureIntegrationShard({
          ...shard,
          ...urls,
          ADEA_INTEGRATION_SERVICE_DATABASE: '1',
          [name]: 'x',
        })
      ).toThrow()
    }
  })
  it('rejects partial, invalid or conflicting shard configuration', () => {
    for (const env of [
      { INTEGRATION_SHARD_INDEX: '1' },
      { INTEGRATION_TOTAL_SHARDS: '2' },
      { INTEGRATION_SHARD_INDEX: '3', INTEGRATION_TOTAL_SHARDS: '2' },
      {
        INTEGRATION_SHARD_INDEX: '1',
        INTEGRATION_TOTAL_SHARDS: '2',
        ADEA_INTEGRATION_SHARD: '2/2',
      },
    ])
      expect(() => configureIntegrationShard(env)).toThrow()
  })
})
