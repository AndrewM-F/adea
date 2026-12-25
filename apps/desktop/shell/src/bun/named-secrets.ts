// Secrets the owner gives ADEA while it runs, under names not known at boot (an installed app's
// tokens, a private app source's token), on Linux and Windows: kept in the OS credential store and
// nowhere else, as the Keychain keeps them on macOS.
//
// `VaultKeyStore` is synchronous and Bun.secrets is not, so each read or write is one short run of
// ADEA's own Bun that calls it and answers, like the `security` run macOS uses. The value goes over
// that process's stdin and stdout, never its arguments or environment. A write is read back before
// it counts. This is the only writer, so an answer is kept in memory until the next write.
import { DevAuthorityError } from '../dev-runtime/authority'
import type { OutsideKeyringSlots, VaultKeyStore } from '../dev-runtime/vault'
import { isolatedBunArgs } from '../isolated-bun'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const TIMEOUT_MS = 10_000

// Runs under `bun -e`. It answers only `{ ok, value }`: the store's own error text may name accounts.
const SCRIPT = `
const { action, service, name, value } = JSON.parse(await Bun.stdin.text())
const answer = (reply) => process.stdout.write(JSON.stringify(reply))
try {
  if (action === 'set') await Bun.secrets.set({ service, name, value })
  if (action === 'delete') await Bun.secrets.delete({ service, name })
  answer({ ok: true, value: await Bun.secrets.get({ service, name }) })
} catch {
  answer({ ok: false })
}
`

type Request = Readonly<{
  action: 'get' | 'set' | 'delete'
  service: string
  name: string
  value?: string
}>
type Reply = Readonly<{ ok: boolean; value?: string | null }>

function askBun(request: Request): Reply {
  const run = Bun.spawnSync([process.execPath, ...isolatedBunArgs(), '-e', SCRIPT], {
    env: withTelemetryOptOut(process.env),
    stdin: Buffer.from(JSON.stringify(request)),
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: TIMEOUT_MS,
    windowsHide: true,
  })
  try {
    return JSON.parse(run.stdout.toString('utf8')) as Reply
  } catch {
    return { ok: false }
  }
}

export function createNamedSecretStore(ask: (request: Request) => Reply = askBun): VaultKeyStore {
  const known = new Map<string, string | null>()
  const run = (request: Request): string | null => {
    const key = `${request.service}\u0000${request.name}`
    known.delete(key)
    const reply = ask(request)
    const value = reply.value ?? null
    if (!reply.ok || (request.action !== 'get' && value !== (request.value ?? null)))
      throw new DevAuthorityError(
        'auth_required',
        `the OS credential store refused to ${request.action}`
      )
    known.set(key, value)
    return value
  }
  return {
    get(service, name) {
      const kept = known.get(`${service}\u0000${name}`)
      const value = kept === undefined ? run({ action: 'get', service, name }) : kept
      return value === null ? undefined : Buffer.from(value, 'utf8')
    },
    set(service, name, secret) {
      run({ action: 'set', service, name, value: secret.toString('utf8') })
    },
    delete(service, name) {
      run({ action: 'delete', service, name })
    },
  }
}

/** `slots`, and any name under one of these services, kept by `createNamedSecretStore`. */
export function withNamedSecrets(
  slots: OutsideKeyringSlots,
  services: readonly string[],
  named: VaultKeyStore = createNamedSecretStore()
): OutsideKeyringSlots {
  const storeOf = (service: string) => (services.includes(service) ? named : slots.store)
  return {
    holds: (service, account) => services.includes(service) || slots.holds(service, account),
    store: {
      get: (service, account) => storeOf(service).get(service, account),
      set: (service, account, secret) => storeOf(service).set(service, account, secret),
      delete: (service, account) => storeOf(service).delete(service, account),
    },
  }
}
