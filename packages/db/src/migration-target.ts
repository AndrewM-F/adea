import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { readDatabaseUrl, isLoopbackDatabaseHost, type DatabaseEnvironment } from './config'

// Production migrations reach Postgres through Cloudflare Access rather than a public Railway TCP
// proxy: `cloudflared access tcp --hostname pg-migrate.adea.dev --url 127.0.0.1:25432` listens on
// this loopback port and forwards over the Railway private network. TLS still runs end to end with
// Postgres, so the peer is verified as `servername` with the reviewed CA (obtained through
// authenticated Railway SSH), never by the loopback hostname.
export const PRODUCTION_MIGRATION_TARGET = Object.freeze({
  host: '127.0.0.1',
  port: 25432,
  database: 'railway',
  role: 'adea_prod_migration',
  servername: 'postgres.railway.internal',
  caSha256: '3022dc74d0ca3f397259f884ae46f49ce41a51b6208a71a6a30d7fcf142f9c90',
})

export function migrationConnection(environment: DatabaseEnvironment = process.env) {
  const connectionUrl = readDatabaseUrl(environment, 'DATABASE_MIGRATION_URL')
  const url = new URL(connectionUrl)
  const target = PRODUCTION_MIGRATION_TARGET
  // The production tunnel also listens on loopback. A loopback URL is disposable only when it is
  // neither on the tunnel port nor for the production role, so production can never skip TLS.
  if (
    isLoopbackDatabaseHost(url.hostname) &&
    Number(url.port || 5432) !== target.port &&
    decodeURIComponent(url.username) !== target.role
  ) {
    return { connectionUrl, options: {} }
  }
  if (
    url.hostname !== target.host ||
    Number(url.port || 5432) !== target.port ||
    decodeURIComponent(url.pathname.slice(1)) !== target.database ||
    decodeURIComponent(url.username) !== target.role ||
    url.hash ||
    url.searchParams.get('sslmode') !== 'verify-full' ||
    [...url.searchParams.keys()].some((key) => key !== 'sslmode')
  ) {
    throw new Error('Migration target does not match the reviewed Railway production identity')
  }
  const ca = readFileSync(
    new URL('../../../.railway/production-postgres-ca.crt', import.meta.url),
    'utf8'
  )
  if (createHash('sha256').update(new X509Certificate(ca).raw).digest('hex') !== target.caSha256) {
    throw new Error('Migration CA does not match the reviewed Railway production trust anchor')
  }
  return {
    connectionUrl,
    options: { tls: { rejectUnauthorized: true as const, servername: target.servername, ca } },
  }
}
