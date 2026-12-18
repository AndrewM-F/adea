// The Database Proof's per-job PostgreSQL service in GitLab CI.
//
// Locally the three Database Proof lanes (the disposable PostgreSQL proof, the fresh-account
// acceptance and the built-Worker desktop auth qualification) start and remove their own Docker
// container. GitLab CI containers have no Docker socket, so there each job gets a PostgreSQL 18
// `services:` instance instead: created for that job alone, removed with it, started with TLS on and
// a self-signed certificate for 127.0.0.1. The job forwards a loopback port to it
// (scripts/ci/ci-postgres-service.ts forward) and reads the certificate the server presents
// (scripts/ci/ci-postgres-service.ts certificate), then sets the variables below.
//
// The lanes still accept no database URL from the environment: they build the administrative URL
// themselves, always as the `postgres` superuser on 127.0.0.1, from a validated port and password.

import { Effect } from 'effect'
import { existsSync, readFileSync } from 'node:fs'

import { hostSync, runHostSync } from '../tooling/host-effect.ts'

export const DB_PROOF_SERVICE = 'ADEA_DB_PROOF_SERVICE'
export const DB_PROOF_SERVICE_PORT = 'ADEA_DB_PROOF_SERVICE_PORT'
export const DB_PROOF_SERVICE_PASSWORD = 'ADEA_DB_PROOF_SERVICE_PASSWORD'
export const DB_PROOF_SERVICE_CERTIFICATE = 'ADEA_DB_PROOF_SERVICE_CERTIFICATE'

/** The job's service instance, and the two administrative URLs a lane builds from it. */
export interface DbProofService {
  readonly port: string
  readonly password: string
  readonly certificatePath: string
  /** The exact plaintext loopback form the fresh-account fixture accepts. */
  readonly plaintextAdminUrl: string
  /** The encrypted form the disposable proof and the built-Worker qualification use. */
  readonly tlsAdminUrl: string
}

/** True when the path names a readable PEM certificate. */
const isPemCertificateEffect = (path: string) =>
  hostSync(
    () =>
      path.length > 0 &&
      existsSync(path) &&
      readFileSync(path, 'utf8').includes('-----BEGIN CERTIFICATE-----')
  )

/**
 * The job's service instance, or null when the lane should start its own container.
 * Fails when the service is selected but described incompletely or unsafely.
 */
export const dbProofServiceEffect = (
  env: Readonly<Record<string, string | undefined>> = process.env
) =>
  Effect.gen(function* () {
    if (env[DB_PROOF_SERVICE] === undefined) return null
    if (env[DB_PROOF_SERVICE] !== '1')
      return yield* Effect.fail(new Error(`${DB_PROOF_SERVICE} must be 1 when set`))
    const port = env[DB_PROOF_SERVICE_PORT] ?? ''
    if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
      return yield* Effect.fail(new Error(`${DB_PROOF_SERVICE_PORT} must be a TCP port`))
    }
    const password = env[DB_PROOF_SERVICE_PASSWORD] ?? ''
    if (!/^[A-Za-z0-9_-]{16,}$/.test(password)) {
      return yield* Effect.fail(
        new Error(`${DB_PROOF_SERVICE_PASSWORD} must be at least 16 URL-safe characters`)
      )
    }
    const certificatePath = env[DB_PROOF_SERVICE_CERTIFICATE] ?? ''
    if (!(yield* isPemCertificateEffect(certificatePath))) {
      return yield* Effect.fail(
        new Error(`${DB_PROOF_SERVICE_CERTIFICATE} must name the service's PEM certificate`)
      )
    }
    const base = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`
    const service: DbProofService = {
      port,
      password,
      certificatePath,
      plaintextAdminUrl: `${base}?sslmode=disable`,
      tlsAdminUrl: `${base}?sslmode=require&connect_timeout=10`,
    }
    return service
  })

/**
 * The job's service instance, or null when the lane should start its own container.
 * Throws when the service is selected but described incompletely or unsafely.
 */
export function dbProofService(
  env: Readonly<Record<string, string | undefined>> = process.env
): DbProofService | null {
  return runHostSync(dbProofServiceEffect(env))
}
