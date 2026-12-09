import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbProofService } from './db-proof-service.mjs'

function withCertificate(run: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-db-proof-service-'))
  try {
    const path = join(directory, 'server.crt')
    writeFileSync(path, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n')
    run(path)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const password = 'service-password-0123456789'

test('no service is selected unless the job opts in', () => {
  expect(dbProofService({})).toBeNull()
  expect(() => dbProofService({ ADEA_DB_PROOF_SERVICE: 'true' })).toThrow()
})

test('the service is always the loopback postgres superuser on the forwarded port', () => {
  withCertificate((certificate) => {
    const service = dbProofService({
      ADEA_DB_PROOF_SERVICE: '1',
      ADEA_DB_PROOF_SERVICE_PORT: '5432',
      ADEA_DB_PROOF_SERVICE_PASSWORD: password,
      ADEA_DB_PROOF_SERVICE_CERTIFICATE: certificate,
    })
    expect(service).toMatchObject({
      port: '5432',
      certificatePath: certificate,
      plaintextAdminUrl: `postgresql://postgres:${password}@127.0.0.1:5432/postgres?sslmode=disable`,
      tlsAdminUrl: `postgresql://postgres:${password}@127.0.0.1:5432/postgres?sslmode=require&connect_timeout=10`,
    })
  })
})

test('an incomplete or unsafe service description is refused', () => {
  withCertificate((certificate) => {
    const valid = {
      ADEA_DB_PROOF_SERVICE: '1',
      ADEA_DB_PROOF_SERVICE_PORT: '5432',
      ADEA_DB_PROOF_SERVICE_PASSWORD: password,
      ADEA_DB_PROOF_SERVICE_CERTIFICATE: certificate,
    }
    for (const change of [
      { ADEA_DB_PROOF_SERVICE_PORT: '' },
      { ADEA_DB_PROOF_SERVICE_PORT: '0' },
      { ADEA_DB_PROOF_SERVICE_PORT: '70000' },
      { ADEA_DB_PROOF_SERVICE_PORT: '5432@evil.example' },
      { ADEA_DB_PROOF_SERVICE_PASSWORD: 'short' },
      { ADEA_DB_PROOF_SERVICE_PASSWORD: 'has@an-at-sign-0123456789' },
      { ADEA_DB_PROOF_SERVICE_CERTIFICATE: '' },
      { ADEA_DB_PROOF_SERVICE_CERTIFICATE: `${certificate}.missing` },
    ]) {
      expect(() => dbProofService({ ...valid, ...change })).toThrow()
    }
  })
})
