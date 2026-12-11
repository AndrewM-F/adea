#!/usr/bin/env bun
// Signs an App Library catalog (adea.app-catalog/v1) for an app source.
//
//   bun scripts/apps/sign-app-catalog.ts generate-key <private-key.pem>
//     Writes a new Ed25519 private key (mode 0600) and prints the public key the desktop app
//     trusts (`{ keyId, publicKey }` in a source's keys, base64 of the raw 32 bytes).
//
//   bun scripts/apps/sign-app-catalog.ts sign <catalog.json> --key <private-key.pem> \
//       --key-id <id> --out <signed.json>
//     Reads the catalog body, signs it, checks the result the way the desktop app does, and
//     writes `{ catalog, keyId, signature }` as canonical JSON.
//
// The private key never leaves the machine that runs this; keep it out of the repository.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import {
  canonicalJson,
  catalogSigningPayload,
  verifyCatalog,
  type CatalogBody,
} from '../../apps/desktop/shell/src/app-packages/catalog'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function option(args: readonly string[], name: string): string {
  const index = args.indexOf(name)
  const value = index === -1 ? undefined : args[index + 1]
  if (!value) fail(`missing ${name}`)
  return value
}

function publicKeyOf(pem: string): string {
  const jwk = createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' })
  if (jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') fail('the key is not an Ed25519 key')
  return Buffer.from(jwk.x, 'base64url').toString('base64')
}

function generateKey(path: string): void {
  if (existsSync(path)) fail(`${path} exists; refusing to overwrite a key`)
  const { privateKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  writeFileSync(path, pem, { mode: 0o600 })
  console.log(JSON.stringify({ publicKey: publicKeyOf(pem) }))
}

function signCatalog(args: readonly string[]): void {
  const [input] = args
  if (!input) fail('missing <catalog.json>')
  const pem = readFileSync(option(args, '--key'), 'utf8')
  const keyId = option(args, '--key-id')
  const out = option(args, '--out')
  const catalog = JSON.parse(readFileSync(input, 'utf8')) as CatalogBody
  const signature = sign(null, catalogSigningPayload(catalog), createPrivateKey(pem)).toString(
    'base64'
  )
  const signed = { catalog, keyId, signature }
  const check = verifyCatalog(signed, {
    source: catalog.source,
    keys: [{ keyId, publicKey: publicKeyOf(pem) }],
  })
  if (!check.ok) fail(`the signed catalog does not verify: ${check.code}`)
  writeFileSync(out, `${canonicalJson(signed)}\n`)
  console.log(
    `signed ${catalog.source} #${catalog.sequence} (${catalog.apps.length} apps) -> ${out}`
  )
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'generate-key') generateKey(rest[0] ?? fail('missing <private-key.pem>'))
else if (command === 'sign') signCatalog(rest)
else
  fail(
    'usage: sign-app-catalog.ts generate-key <key.pem> | sign <catalog.json> --key <key.pem> --key-id <id> --out <signed.json>'
  )
