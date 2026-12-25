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
import { Data, Effect } from 'effect'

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
import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** A refusal the command reports on its own line before it exits 1. */
class SignCatalogRefusal extends Data.TaggedError('SignCatalogRefusal')<{
  readonly message: string
}> {}

type Signing<A> = Effect.Effect<A, SignCatalogRefusal | HostOperationFailure>

const fail = (message: string) => Effect.fail(new SignCatalogRefusal({ message }))

function optional(args: readonly string[], name: string): Signing<string | undefined> {
  const index = args.indexOf(name)
  if (index === -1) return Effect.succeed(undefined)
  const value = args[index + 1]
  if (!value || value.startsWith('--')) return fail(`missing value for ${name}`)
  return Effect.succeed(value)
}

function option(args: readonly string[], name: string): Signing<string> {
  return optional(args, name).pipe(
    Effect.flatMap((value) =>
      value === undefined ? fail(`missing ${name}`) : Effect.succeed(value)
    )
  )
}

function publicKeyOf(pem: string): Signing<string> {
  return Effect.gen(function* () {
    const jwk = yield* hostSync(() =>
      createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' })
    )
    if (jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string')
      return yield* fail('the key is not an Ed25519 key')
    return Buffer.from(jwk.x, 'base64url').toString('base64')
  })
}

function generateKey(path: string): Signing<void> {
  return Effect.gen(function* () {
    const pem = yield* hostSync(() => {
      const { privateKey } = generateKeyPairSync('ed25519')
      return privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    })
    yield* hostSync(() => writeFileSync(path, pem, { mode: 0o600, flag: 'wx' }))
    console.log(JSON.stringify({ publicKey: yield* publicKeyOf(pem) }))
  })
}

type Signer = Readonly<{ pem: string; key: CatalogKey }>

function signer(args: readonly string[]): Signing<Signer> {
  return Effect.gen(function* () {
    const keyPath = yield* option(args, '--key')
    const pem = yield* hostSync(() => readFileSync(keyPath, 'utf8'))
    const keyId = yield* option(args, '--key-id')
    return { pem, key: { keyId, publicKey: yield* publicKeyOf(pem) } }
  })
}

function writeSigned(
  catalog: CatalogBody,
  { pem, key }: Signer,
  args: readonly string[]
): Signing<void> {
  return Effect.gen(function* () {
    const out = yield* option(args, '--out')
    const signature = yield* hostSync(() =>
      sign(null, catalogSigningPayload(catalog), createPrivateKey(pem)).toString('base64')
    )
    const signed = { catalog, keyId: key.keyId, signature }
    const check = verifyCatalog(signed, {
      source: catalog.source,
      keys: [key],
      everyEntry: true,
    })
    if (!check.ok) return yield* fail(`the signed catalog does not verify: ${check.code}`)
    yield* hostSync(() => writeFileDurably(out, `${canonicalJson(signed)}\n`))
    console.log(
      `signed ${catalog.source} #${catalog.sequence} (${catalog.apps.length} apps) -> ${out}`
    )
  })
}

function readPrevious(
  path: string,
  key: CatalogKey,
  args: readonly string[]
): Signing<CatalogBody> {
  return Effect.gen(function* () {
    const previousKeyId = yield* optional(args, '--previous-key-id')
    const previousPublicKey = yield* optional(args, '--previous-public-key')
    if ((previousKeyId === undefined) !== (previousPublicKey === undefined))
      return yield* fail('--previous-key-id and --previous-public-key must be supplied together')
    const keys =
      previousKeyId && previousPublicKey
        ? [{ keyId: previousKeyId, publicKey: previousPublicKey }]
        : [key]
    const previous = yield* hostSync(
      () =>
        JSON.parse(readFileSync(path, 'utf8')) as {
          catalog?: { source?: string; issuedAt?: string }
        }
    )
    const signedAt = Date.parse(previous?.catalog?.issuedAt ?? '')
    if (!Number.isFinite(signedAt))
      return yield* fail('the previous catalog has no valid issue date')
    const checked = verifyCatalog(previous, {
      source: previous.catalog?.source ?? '',
      keys,
      now: Math.min(signedAt, Date.now()),
      everyEntry: true,
    })
    if (!checked.ok) return yield* fail(`the previous catalog does not verify: ${checked.code}`)
    return checked.value.catalog
  })
}

function mergeRevocations(
  current: readonly CatalogRevocation[],
  added: readonly CatalogRevocation[]
): readonly CatalogRevocation[] {
  const entries = new Map<string, CatalogRevocation>()
  for (const item of [...current, ...added]) entries.set(`${item.id}@${item.version ?? ''}`, item)
  return [...entries.values()]
}

function signCatalog(args: readonly string[]): Signing<void> {
  return Effect.gen(function* () {
    const [input] = args
    if (!input) return yield* fail('missing <catalog.json>')
    const signing = yield* signer(args)
    const body = yield* hostSync(() => JSON.parse(readFileSync(input, 'utf8')) as CatalogBody)
    const check = verifyCatalog(body, { source: body?.source ?? '', keys: [], everyEntry: true })
    if (!check.ok) return yield* fail(`the catalog body does not verify: ${check.code}`)
    const previousPath = yield* optional(args, '--previous')
    if (!previousPath) return yield* writeSigned(body, signing, args)
    const previous = yield* readPrevious(previousPath, signing.key, args)
    if (previous.source !== body.source)
      return yield* fail('the previous catalog is from a different source')
    yield* writeSigned(
      {
        ...body,
        sequence: Math.max(body.sequence, previous.sequence + 1),
        revoked: mergeRevocations(previous.revoked, body.revoked),
      },
      signing,
      args
    )
  })
}

function revoke(args: readonly string[]): Signing<void> {
  return Effect.gen(function* () {
    const [path] = args
    if (!path) return yield* fail('missing <published.json>')
    const id = yield* option(args, '--id')
    const version = yield* optional(args, '--version')
    const reason = (yield* option(args, '--reason')).trim()
    if (!isAppId(id)) return yield* fail('invalid app id')
    if (version !== undefined && !isSemver(version)) return yield* fail('invalid app version')
    if (!reason || reason.length > 200) return yield* fail('the reason must be 1 to 200 characters')
    const signing = yield* signer(args)
    const previous = yield* readPrevious(path, signing.key, args)
    const source = yield* optional(args, '--source')
    if (source !== undefined && source !== previous.source)
      return yield* fail('the previous catalog is from a different source')
    yield* writeSigned(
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
  })
}

/** The command line; a refusal prints its reason and exits 1. */
export const mainEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const [command, ...rest] = argv
    if (command === 'generate-key') {
      const path = rest[0]
      return yield* path === undefined ? fail('missing <private-key.pem>') : generateKey(path)
    }
    if (command === 'sign') return yield* signCatalog(rest)
    if (command === 'revoke') return yield* revoke(rest)
    return yield* fail(
      'usage: sign-app-catalog.ts generate-key <key.pem> | sign <catalog.json> | revoke <published.json> --id <app-id> [--version <version>] --reason <reason> (sign and revoke require --key <key.pem> --key-id <id> --out <signed.json>)'
    )
  }).pipe(
    Effect.catchTag('SignCatalogRefusal', ({ message }) =>
      Effect.sync(() => {
        console.error(message)
        process.exit(1)
      })
    )
  )

runHostSync(mainEffect(process.argv.slice(2)))
