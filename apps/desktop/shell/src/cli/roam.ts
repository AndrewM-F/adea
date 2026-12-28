// Pi Roam under `adea serve`: the desktop's own owner (pi-device/roam-owner.ts) without a window. It
// runs every agent turn of this machine: the signed-in workspace's, over the relay
// (pi-device/roam-relay.ts), and with `--dev-runtime` those of a machine paired with full control,
// or of the account's own devices the operator approved (`peer.roam`).
//
// A provider key is entered on this machine only (`adea roam key add`). It waits in a file sealed
// under the device seed, and the running serve copies it into Roam's own store. The model of new
// chats is chosen the same way (`adea roam model use`): Roam starts none without one.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { spendCapAmount } from '../../../../../packages/types/src/octy-spend-cap'
import type { RoamHostStatus } from '../../../../../packages/types/src/roam/host'
import type { RoamProvider } from '../../../../../packages/types/src/roam/providers'
import type { RoamProviderModels } from '../../../../../packages/types/src/roam/setup'
import type { RoamTurnEvent } from '../../../../../packages/types/src/roam/turns'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import type { RoamSession } from '../local-agent/roam-routes'
import { opaqueId } from '../pi-device/local-credentials'
import {
  createDeviceMachineProviderKeys,
  type MachineProviderKeys,
} from '../pi-device/machine-provider-keys'
import { placeRoamBridge, shippedRoamBridge } from '../pi-device/roam-bridge-file'
import { createRoamOwner, roamScope } from '../pi-device/roam-owner'
import { createRoamRuntime } from '../pi-device/roam-runtime-install'
import { createSelectedRoamHost } from '../pi-device/roam-selected-host'
import { createPiHostSpendCaps, piHostSpendCapPath } from '../pi-device/spend-cap'
import { headlessPlace } from './headless-place'
import { readCliConfig, roamModelsPath, type RunAnswer } from './state'

export { roamModelsPath }

/** How often serve looks at the operator's choice and keys. */
const CHECK_MS = 5_000
/** Nobody is there to press "try again", so a start that failed is tried less and less often. */
const RETRY_MS = 60_000
const RETRY_LIMIT_MS = 30 * 60_000
const KEY_MS = 60_000
/** How long the turn of `adea run` may take. */
const RUN_MS = 10 * 60_000

/** Which provider in Roam each saved key became, by the key's id. Holds no part of a key. */
type Copied = Readonly<Record<string, Readonly<{ provider: string; revision: number }>>>

export function cliRoamKeys(dataDir: string, store: VaultKeyStore): MachineProviderKeys {
  return createDeviceMachineProviderKeys(dataDir, store, () => opaqueId('crd', Date.now()))
}

/** Changes when the saved keys do. Looking at it opens no key and asks no secret store. */
function keysVersion(dataDir: string): string {
  const path = join(dataDir, 'pi-device', 'machine-provider-keys.json')
  const file = statSync(path, { throwIfNoEntry: false })
  return file ? `${file.ino} ${file.mtimeMs} ${file.size}` : 'none'
}

async function providersOf(roam: RoamSession): Promise<readonly RoamProvider[]> {
  const listed = Promise.withResolvers<readonly RoamProvider[]>()
  const timer = setTimeout(() => listed.reject(new Error('timeout')), KEY_MS)
  const stop = roam.watch(
    'providers.watch',
    {},
    {
      event: (event) => listed.resolve((event as { providers: readonly RoamProvider[] }).providers),
      end: (error) => listed.reject(new Error(error?.code ?? 'unavailable')),
    }
  )
  try {
    return await listed.promise
  } finally {
    clearTimeout(timer)
    stop()
  }
}

/** Makes Roam's providers match the keys the operator saved. Only what this made is removed. */
export async function copyRoamKeys(
  input: Readonly<{
    roam: RoamSession
    keys: Pick<MachineProviderKeys, 'secrets'>
    /** Where it is kept which provider each key became. */
    file: string
    /** Receives a provider's name and a code only. */
    log: (line: string) => void
  }>
): Promise<boolean> {
  const { roam, file } = input
  const wanted = input.keys.secrets()
  let copied: Copied = {}
  try {
    copied = JSON.parse(readFileSync(file, 'utf8')) as Copied
  } catch (error) {
    // A damaged list is made again: each key then takes the place of the provider of its type.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') input.log('keys_list_unreadable')
  }
  if (wanted.length === 0 && Object.keys(copied).length === 0) return true
  const keep = (next: Copied) => {
    copied = next
    writeFileDurably(file, `${JSON.stringify(next)}\n`, { mode: 0o600, directoryMode: 0o700 })
  }
  let there = await providersOf(roam)
  let whole = true
  const ask = async (type: string, op: string, body: unknown) => {
    const answer = await roam.call(op, body, AbortSignal.timeout(KEY_MS))
    if ('ok' in answer) return answer
    if (op === 'providers.remove' && answer.error.code === 'not_found') return { ok: null }
    whole = false
    input.log(`key for ${type}: ${answer.error.reason ?? answer.error.code}`)
    return undefined
  }
  for (const [id, { provider }] of Object.entries(copied)) {
    if (wanted.some((key) => key.credentialId === id)) continue
    const type = there.find((each) => each.provider === provider)?.type ?? 'a removed provider'
    if (await ask(type, 'providers.remove', { provider })) {
      there = there.filter((each) => each.provider !== provider)
      const { [id]: _gone, ...rest } = copied
      keep(rest)
    }
  }
  for (const { credentialId, provider: type, revision, secret: key } of wanted) {
    const mine = copied[credentialId]
    const row =
      there.find(({ provider }) => provider === mine?.provider) ??
      there.find(
        (each) =>
          each.type === type && !Object.values(copied).some((one) => one.provider === each.provider)
      )
    if (mine && row?.provider === mine.provider && row.set && mine.revision === revision) continue
    const replace = row ? { replace: row.provider } : {}
    const answer = await ask(type, 'providers.setKey', { type, key, ...replace })
    const provider = (answer?.ok as { provider?: unknown } | null | undefined)?.provider
    if (typeof provider === 'string') keep({ ...copied, [credentialId]: { provider, revision } })
  }
  return whole
}

/** Lists the models Roam offers here, as `<provider>/<model>`, and makes the operator's choice the
 * model of new chats. No other is ever put in its place. */
export async function useRoamModel(
  input: Readonly<{
    roam: RoamSession
    /** The operator's choice. Without one, what Roam has stays. */
    model: string | undefined
    /** Where the list is kept. */
    file: string
    log: (line: string) => void
  }>
): Promise<boolean> {
  const { roam, model } = input
  const types = new Map((await providersOf(roam)).map((each) => [each.provider, each.type]))
  const read = await roam.call('setup.models', {}, AbortSignal.timeout(KEY_MS))
  if ('error' in read) {
    input.log(`models: ${read.error.reason ?? read.error.code}`)
    return false
  }
  const offered = (read.ok as readonly RoamProviderModels[]).flatMap(({ provider, models }) =>
    models.map((each) => ({
      provider,
      model: each.model,
      name: `${types.get(provider) ?? provider}/${each.model}`,
      ...(each.reasoning ? {} : { thinking: 'off' }),
    }))
  )
  const names = [...new Set(offered.map(({ name }) => name))]
  writeFileDurably(input.file, `${JSON.stringify(names)}\n`, { mode: 0o600, directoryMode: 0o700 })
  if (model === undefined) return true
  const picked = offered.find(({ name }) => name === model)
  if (!picked) {
    input.log(`model ${model}: no provider here offers it (adea roam model list)`)
    return false
  }
  const { name: _name, ...choice } = picked
  const set = await roam.call('setup.setModel', choice, AbortSignal.timeout(KEY_MS))
  if ('ok' in set) return true
  input.log(`model ${model}: ${set.error.reason ?? set.error.code}`)
  return false
}

/** One message in a chat of its own, for `adea run`: does this machine answer at all? */
export async function runInRoam(
  roam: RoamSession,
  text: string,
  limitMs = RUN_MS
): Promise<RunAnswer> {
  const requestId = randomUUID()
  const made = await roam.call(
    'turns.create',
    { requestId, name: 'adea run' },
    AbortSignal.timeout(KEY_MS)
  )
  if ('error' in made) return { code: made.error.reason ?? made.error.code }
  const { session } = made.ok as { session: string }
  const { promise, resolve } = Promise.withResolvers<RunAnswer>()
  const timer = setTimeout(() => resolve({ code: 'timed_out' }), limitMs)
  const stop = roam.watch(
    'turns.run',
    { session, text, requestId, onCancel: 'stop' },
    {
      event(value) {
        const event = value as RoamTurnEvent
        if (event.type !== 'state') return
        if (event.state === 'answered') resolve({ reply: event.text ?? '' })
        else if (event.state === 'failed') resolve({ code: event.reason })
        else if (event.state === 'stopped' || event.state === 'waiting')
          resolve({ code: event.state })
      },
      end: (error) => resolve({ code: error?.reason ?? error?.code ?? 'unavailable' }),
    }
  )
  try {
    return await promise
  } finally {
    clearTimeout(timer)
    stop()
  }
}

type Owner = Pick<ReturnType<typeof createRoamOwner>, 'apply' | 'close' | 'session' | 'status'>

/** Follows the operator's keys and model while serve runs. */
export function followRoam(
  input: Readonly<{
    owner: Owner
    wanted: () => boolean
    workspaceId: string
    keys: () => Pick<MachineProviderKeys, 'secrets'>
    /** Changes when the saved keys do. */
    keysVersion: () => string
    file: string
    /** The model the operator chose for new chats. */
    model: () => string | undefined
    modelsFile: string
    log: (line: string) => void
    checkMs?: number
    retryMs?: number
  }>
) {
  const { owner, log } = input
  let was = false
  let failures = 0
  let retryAt = 0
  /** The saved keys and the model that Roam has. */
  let done: string | undefined
  let said = ''
  let looking: Promise<void> | undefined
  const say = (line: string) => {
    if (line !== said) log(line)
    said = line
  }

  async function look(): Promise<void> {
    const on = input.wanted()
    if (on !== was) {
      was = on
      failures = 0
      retryAt = 0
      done = undefined
      await owner.apply()
      return
    }
    if (!on) return
    const { state } = owner.status()
    if (state === 'failed') {
      const wait = Math.min((input.retryMs ?? RETRY_MS) * 2 ** failures, RETRY_LIMIT_MS)
      if (retryAt === 0) retryAt = performance.now() + wait
      else if (performance.now() >= retryAt) {
        failures += 1
        retryAt = 0
        await owner.apply()
      }
      return
    }
    if (state !== 'ready') return
    failures = 0
    retryAt = 0
    const roam = owner.session(input.workspaceId)
    if (!roam) return
    const model = input.model()
    const now = `${input.keysVersion()} ${model ?? ''}`
    if (now === done) return
    if (!(await copyRoamKeys({ roam, keys: input.keys(), file: input.file, log: say }))) return
    if (await useRoamModel({ roam, model, file: input.modelsFile, log: say })) done = now
  }

  const check = () => {
    looking ??= look()
      .catch((error: unknown) => say(`keys: ${(error as Error).message}`))
      .finally(() => {
        looking = undefined
      })
    return looking
  }
  void check()
  const timer = setInterval(() => void check(), input.checkMs ?? CHECK_MS)
  timer.unref?.()

  return {
    check,
    /** Undefined while Roam is off. */
    session: (): RoamSession | undefined => owner.session(input.workspaceId),
    status: (): RoamHostStatus => owner.status(),
    /** Ends every run and Roam. */
    async stop(): Promise<void> {
      clearInterval(timer)
      await owner.close()
      await looking
    },
  }
}

export type HeadlessRoam = ReturnType<typeof followRoam>

export function startHeadlessRoam(
  input: Readonly<{
    serveDataDir: string
    entryDir: string
    cloudOrigin: string
    credentialStore: VaultKeyStore
    log: (line: string) => void
  }>
): HeadlessRoam {
  const { serveDataDir } = input
  const { dataDir, identity } = headlessPlace(input)
  const caps = createPiHostSpendCaps(piHostSpendCapPath(serveDataDir))
  let needed = false
  let model: string | undefined
  // Roam runs once a provider key is saved: without one it could answer nothing. A file that stops
  // being readable never ends the runs: what it said last stands.
  const wanted = () => {
    try {
      model = readCliConfig(serveDataDir).roamModel
      needed = cliRoamKeys(serveDataDir, input.credentialStore).list().length > 0
    } catch {
      /* serve itself says that the file cannot be read */
    }
    return needed
  }
  const packaged = join(input.entryDir, 'roam-bridge', 'bridge.mjs')
  const owner = createRoamOwner({
    dataDir,
    profile: null,
    runtime: createRoamRuntime({ dataDir }),
    bridge: (release) =>
      placeRoamBridge({
        source: existsSync(packaged) ? packaged : shippedRoamBridge(import.meta.dir),
        dataDir,
        release,
      }),
    host: (release) => createSelectedRoamHost({ ...release, profile: null, dataDir, identity }),
    wanted,
    scope: () => roamScope(identity),
    capUsd: (workspaceId) => spendCapAmount(caps.capUsd(workspaceId)),
    log: (line) => input.log(line.replace(/^desktop shell: /, '')),
  })
  return followRoam({
    owner,
    wanted,
    workspaceId: identity.currentScope().workspaceId,
    keys: () => cliRoamKeys(serveDataDir, input.credentialStore),
    keysVersion: () => keysVersion(serveDataDir),
    file: join(dataDir, 'roam-keys.json'),
    model: () => model,
    modelsFile: roamModelsPath(serveDataDir),
    log: (line) => input.log(`Pi Roam ${line}`),
  })
}
