/** Map Code Foundry's generic shard inputs to the existing integration inventory. */
export function configureIntegrationShard(environment: Record<string, string | undefined>): void {
  const index = environment.INTEGRATION_SHARD_INDEX
  const total = environment.INTEGRATION_TOTAL_SHARDS
  if (index === undefined && total === undefined) return
  if (total !== '2' || index === undefined || !['1', '2'].includes(index)) {
    throw new Error('Integration shard inputs must identify shard 1 or 2 of 2')
  }
  // A GitLab job's Postgres service is created for that job alone and removed with it, so it is a
  // fresh owned database too. The job opts in explicitly and names it through the URLs below; every
  // other inherited database input is still refused.
  const serviceDatabase = environment.ADEA_INTEGRATION_SERVICE_DATABASE === '1'
  // The migration-snapshot capture proofs get a second per-job service for their scratch databases.
  const serviceUrls = [
    'DATABASE_URL',
    'DATABASE_URL_UNPOOLED',
    'DATABASE_MIGRATION_URL',
    'MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL',
  ]
  if (serviceDatabase && serviceUrls.some((name) => !environment[name])) {
    throw new Error(`A service database must set ${serviceUrls.join(', ')}`)
  }
  for (const name of [
    'AUTH_DATABASE_URL',
    ...(serviceDatabase ? [] : serviceUrls),
    'ADEA_POSTGRES_PORT',
    'ADEA_INTEGRATION_RUN_ID',
  ]) {
    if (environment[name]) {
      throw new Error(`Sharded integration requires a fresh owned database: ${name}`)
    }
  }
  if (
    environment.ADEA_INTEGRATION_RESOURCE_MODE &&
    environment.ADEA_INTEGRATION_RESOURCE_MODE !== 'disposable'
  ) {
    throw new Error('Sharded integration requires disposable database resources')
  }
  const shard = `${index}/${total}`
  if (environment.ADEA_INTEGRATION_SHARD && environment.ADEA_INTEGRATION_SHARD !== shard) {
    throw new Error('Conflicting integration shard inputs')
  }
  environment.ADEA_INTEGRATION_SHARD = shard
}

if (import.meta.main) {
  configureIntegrationShard(process.env)
  await import('./test-integration.ts')
}
