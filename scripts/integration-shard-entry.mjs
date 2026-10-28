/** Map Code Foundry's generic shard inputs to the existing integration inventory. */
export function configureIntegrationShard(env) {
  const index = env.INTEGRATION_SHARD_INDEX
  const total = env.INTEGRATION_TOTAL_SHARDS
  if (index === undefined && total === undefined) return
  if (total !== '2' || !['1', '2'].includes(index)) {
    throw new Error('Integration shard inputs must identify shard 1 or 2 of 2')
  }
  for (const name of [
    'AUTH_DATABASE_URL',
    'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL',
    'DATABASE_URL',
    'DATABASE_URL_UNPOOLED',
    'DATABASE_MIGRATION_URL',
    'ADEA_POSTGRES_PORT',
    'ADEA_INTEGRATION_RUN_ID',
  ]) {
    if (env[name]) throw new Error(`Sharded integration requires a fresh owned database: ${name}`)
  }
  if (env.ADEA_INTEGRATION_RESOURCE_MODE && env.ADEA_INTEGRATION_RESOURCE_MODE !== 'disposable') {
    throw new Error('Sharded integration requires disposable database resources')
  }
  const shard = `${index}/${total}`
  if (env.ADEA_INTEGRATION_SHARD && env.ADEA_INTEGRATION_SHARD !== shard) {
    throw new Error('Conflicting integration shard inputs')
  }
  env.ADEA_INTEGRATION_SHARD = shard
}

if (import.meta.main) {
  configureIntegrationShard(process.env)
  await import('./test-integration.mjs')
}
