// `adea roam`: turns Pi Roam on or off for this machine's headless Dev Runtime, and keeps the
// provider keys its chats use. A running serve follows both within seconds. A key is read without
// echo or from piped input, is sealed on disk, and is never printed.
import { randomBytes } from 'node:crypto'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { cliRoamKeys } from './roam'
import { processAlive, readCliConfig, readServeStatus, writeCliConfig } from './state'

const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/
const KEY_BYTES_MAX = 8192

const ROAM_USAGE = `adea roam                     show whether Pi Roam is on here
  adea roam on | off
  adea roam key list
  adea roam key add <provider>       reads the key without echo, or from piped standard input
  adea roam key remove <provider>`

type Input = Readonly<{
  args: readonly string[]
  dataDir: string
  store: () => VaultKeyStore
  out: (line: string) => void
  err: (line: string) => void
  readSecret: (question: string) => Promise<string | null>
}>

function standing(dataDir: string): string {
  if (readCliConfig(dataDir).roamTurns !== true) return 'off (adea roam on)'
  const serve = readServeStatus(dataDir)
  if (!serve || serve.status === 'stopped' || !processAlive(serve.pid))
    return 'on, and starts with adea serve --listen --dev-runtime'
  if (serve.devRuntime !== 'headless')
    return 'on, but this adea serve runs without --listen --dev-runtime, which Pi Roam needs'
  return `on: ${serve.roam ?? 'starting'}`
}

/** Runs one `adea roam` command; returns the process exit code. */
export async function runRoamCommand(input: Input): Promise<number> {
  const [action, verb, provider] = input.args
  const usage = () => {
    input.err(`usage: ${ROAM_USAGE}`)
    return 2
  }
  if (action === undefined) {
    input.out(`Pi Roam: ${standing(input.dataDir)}`)
    return 0
  }
  if (action === 'on' || action === 'off') {
    if (verb !== undefined) return usage()
    const { roamTurns: _was, ...kept } = readCliConfig(input.dataDir)
    writeCliConfig(input.dataDir, action === 'on' ? { ...kept, roamTurns: true } : kept)
    input.out(
      action === 'on'
        ? `Pi Roam: ${standing(input.dataDir)}`
        : 'Pi Roam is off. A running adea serve stops its chats and Pi Roam; nothing is deleted.'
    )
    return 0
  }
  if (action !== 'key') return usage()
  const keys = cliRoamKeys(input.dataDir, input.store())
  if (verb === 'list' && provider === undefined) {
    const saved = keys.list()
    if (saved.length === 0) input.out('No keys (adea roam key add <provider>).')
    for (const key of saved) input.out(`${key.provider}  saved ${key.rotatedAt ?? key.createdAt}`)
    return 0
  }
  if ((verb !== 'add' && verb !== 'remove') || !provider || !PROVIDER.test(provider)) return usage()
  const saved = keys.list().find((key) => key.provider === provider)
  if (verb === 'remove') {
    if (!saved) {
      input.err(`there is no key for ${provider}`)
      return 1
    }
    keys.revoke(saved.credentialId)
    input.out(`The ${provider} key is removed. A running adea serve removes it from Pi Roam too.`)
    return 0
  }
  const secret = (await input.readSecret(`${provider} API key (not shown): `))?.trim()
  if (!secret) {
    input.err('no key was given')
    return 1
  }
  if (Buffer.byteLength(secret) > KEY_BYTES_MAX) {
    input.err('that is too long for a key')
    return 1
  }
  const idempotencyKey = `adea-cli-${randomBytes(12).toString('hex')}`
  if (saved)
    keys.rotate(saved.credentialId, { expectedRevision: saved.revision, secret, idempotencyKey })
  else keys.create({ provider, connectorRef: provider, secret, idempotencyKey })
  input.out(
    `The ${provider} key is saved, sealed on this machine. adea serve copies it into Pi Roam while that is on, and its log says so if Pi Roam refuses it.`
  )
  return 0
}
