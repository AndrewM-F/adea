#!/usr/bin/env bun
// Signs an App Library catalog (adea.app-catalog/v1) for an app source.
//
//   bun scripts/apps/sign-app-catalog.ts generate-key <private-key.pem>
//     Writes a new Ed25519 private key (mode 0600) and prints the public key the desktop app
//     trusts (`{ keyId, publicKey }` in a source's keys, base64 of the raw 32 bytes).
//
//   bun scripts/apps/sign-app-catalog.ts sign <catalog.json> --key <private-key.pem> \
//       --key-id <id> --out <signed.json> [--previous <published.json>]
//   bun scripts/apps/sign-app-catalog.ts revoke <published.json> --id <app-id> \
//       [--version <version>] --reason <reason> --key <private-key.pem> --key-id <id> --out <signed.json>
//
// The private key never leaves the machine that runs this; keep it out of the repository.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

import {
  canonicalJson,
  catalogSigningPayload,
  verifyCatalog,
  type CatalogBody,
  type CatalogKey,
  type CatalogRevocation,
} from '../../apps/desktop/shell/src/app-packages/catalog'
import { isAppId, isSemver } from '../../apps/desktop/shell/src/app-packages/manifest'
import { writeFileDurably } from '../../apps/desktop/shell/src/durable-file'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function optional(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) fail(`missing value for ${name}`)
  return value
}

function option(args: readonly string[], name: string): string {
  return optional(args, name) ?? fail(`missing ${name}`)
}

function publicKeyOf(pem: string): string {
  const jwk = createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' })
  if (jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') fail('the key is not an Ed25519 key')
  return Buffer.from(jwk.x, 'base64url').toString('base64')
}

function generateKey(path: string): void {
  const { privateKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  writeFileSync(path, pem, { mode: 0o600, flag: 'wx' })
  console.log(JSON.stringify({ publicKey: publicKeyOf(pem) }))
}

type Signer = Readonly<{ pem: string; key: CatalogKey }>

function signer(args: readonly string[]): Signer {
  const pem = readFileSync(option(args, '--key'), 'utf8')
  return { pem, key: { keyId: option(args, '--key-id'), publicKey: publicKeyOf(pem) } }
}

function writeSigned(catalog: CatalogBody, { pem, key }: Signer, args: readonly string[]): void {
  const out = option(args, '--out')
  const signature = sign(null, catalogSigningPayload(catalog), createPrivateKey(pem)).toString(
    'base64'
  )
  const signed = { catalog, keyId: key.keyId, signature }
  const check = verifyCatalog(signed, {
    source: catalog.source,
    keys: [key],
  })
  if (!check.ok) fail(`the signed catalog does not verify: ${check.code}`)
  writeFileDurably(out, `${canonicalJson(signed)}\n`)
  console.log(
    `signed ${catalog.source} #${catalog.sequence} (${catalog.apps.length} apps) -> ${out}`
  )
}

function readPrevious(path: string, key: CatalogKey, args: readonly string[]): CatalogBody {
  const previousKeyId = optional(args, '--previous-key-id')
  const previousPublicKey = optional(args, '--previous-public-key')
  if ((previousKeyId === undefined) !== (previousPublicKey === undefined))
    fail('--previous-key-id and --previous-public-key must be supplied together')
  const keys =
    previousKeyId && previousPublicKey
      ? [{ keyId: previousKeyId, publicKey: previousPublicKey }]
      : [key]
  const previous = JSON.parse(readFileSync(path, 'utf8')) as {
    catalog?: { source?: string; issuedAt?: string }
  }
  const signedAt = Date.parse(previous?.catalog?.issuedAt ?? '')
  if (!Number.isFinite(signedAt)) fail('the previous catalog has no valid issue date')
  const checked = verifyCatalog(previous, {
    source: previous.catalog?.source ?? '',
    keys,
    now: Math.min(signedAt, Date.now()),
  })
  if (!checked.ok) fail(`the previous catalog does not verify: ${checked.code}`)
  return checked.value.catalog
}

function mergeRevocations(
  current: readonly CatalogRevocation[],
  added: readonly CatalogRevocation[]
): readonly CatalogRevocation[] {
  const entries = new Map<string, CatalogRevocation>()
  for (const item of [...current, ...added]) entries.set(`${item.id}@${item.version ?? ''}`, item)
  return [...entries.values()]
}

function signCatalog(args: readonly string[]): void {
  const [input] = args
  if (!input) fail('missing <catalog.json>')
  const signing = signer(args)
  const body = JSON.parse(readFileSync(input, 'utf8')) as CatalogBody
  const check = verifyCatalog(body, { source: body?.source ?? '', keys: [] })
  if (!check.ok) fail(`the catalog body does not verify: ${check.code}`)
  const previousPath = optional(args, '--previous')
  if (!previousPath) return writeSigned(body, signing, args)
  const previous = readPrevious(previousPath, signing.key, args)
  if (previous.source !== body.source) fail('the previous catalog is from a different source')
  writeSigned(
    {
      ...body,
      sequence: Math.max(body.sequence, previous.sequence + 1),
      revoked: mergeRevocations(previous.revoked, body.revoked),
    },
    signing,
    args
  )
}

function revoke(args: readonly string[]): void {
  const [path] = args
  if (!path) fail('missing <published.json>')
  const id = option(args, '--id')
  const version = optional(args, '--version')
  const reason = option(args, '--reason').trim()
  if (!isAppId(id)) fail('invalid app id')
  if (version !== undefined && !isSemver(version)) fail('invalid app version')
  if (!reason || reason.length > 200) fail('the reason must be 1 to 200 characters')
  const signing = signer(args)
  const previous = readPrevious(path, signing.key, args)
  const source = optional(args, '--source')
  if (source !== undefined && source !== previous.source)
    fail('the previous catalog is from a different source')
  writeSigned(
    {
      ...previous,
      sequence: previous.sequence + 1,
      issuedAt: new Date().toISOString(),
      revoked: mergeRevocations(previous.revoked, [
        { id, ...(version ? { version } : {}), reason },
      ]),
    },
    signing,
    args
  )
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'generate-key') generateKey(rest[0] ?? fail('missing <private-key.pem>'))
else if (command === 'sign') signCatalog(rest)
else if (command === 'revoke') revoke(rest)
else
  fail(
    'usage: sign-app-catalog.ts generate-key <key.pem> | sign <catalog.json> | revoke <published.json> --id <app-id> [--version <version>] --reason <reason> (sign and revoke require --key <key.pem> --key-id <id> --out <signed.json>)'
  )
