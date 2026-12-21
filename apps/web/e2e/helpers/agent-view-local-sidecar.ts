// The desktop shell's side of the Agent view for the no-account e2e flows. Playwright runs under
// Node, but the machine's conversation store is a Bun SQLite database, so the spec starts this
// process under Bun. It runs the shell's own local agent (sealed store, relay session) against the
// real Pi host bundle, with only the model provider scripted, and answers the three bridge commands
// the renderer uses (`local_agent_request`, `local_agent_content`, `local_agent_invoke`) over
// loopback HTTP. Environment: ADEA_PI_HOST_BUNDLE, SIDECAR_PORT, PI_HOST_PORT, WORKSPACE_ID,
// MODEL_API_KEY. It prints `READY` once the host answers.
import { createHash, randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { fakeModelProviderSource } from '../../../desktop/tests/support/fake-model-provider'
import { createLocalAgent } from '../../../desktop/shell/src/local-agent/service'
import { openLocalAgentStore } from '../../../desktop/shell/src/local-agent/store'
import { piHostLogPath, startPiHost } from '../../../desktop/shell/src/pi-device/host'
import {
  deriveMachineProviderKeysKey,
  derivePiDeviceIdentity,
} from '../../../desktop/shell/src/pi-device/identity'
import { opaqueId } from '../../../desktop/shell/src/pi-device/local-credentials'
import { createMachineProviderKeys } from '../../../desktop/shell/src/pi-device/machine-provider-keys'
import { deriveLocalPiDevicePairing } from '../../../desktop/shell/src/pi-device/local-pairing'

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const bundle = required('ADEA_PI_HOST_BUNDLE')
const sidecarPort = Number(required('SIDECAR_PORT'))
const hostPort = Number(required('PI_HOST_PORT'))
const workspaceId = required('WORKSPACE_ID')
const apiKey = required('MODEL_API_KEY')

/**
 * Whether the Pi host will trust a store under `base`: it refuses one with an ancestor that is
 * neither root's nor ours, or that others can write without the sticky bit
 * (PI_HOST_STORE_OWNERSHIP_DIRECTORY_NOT_TRUSTED). A CI job's TMPDIR can be such a directory.
 */
function trustedBase(base: string): boolean {
  const uid = process.getuid?.()
  if (uid === undefined) return true
  try {
    let path = realpathSync(base)
    for (;;) {
      const info = lstatSync(path)
      const shared = (info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0
      if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || shared) return false
      if (dirname(path) === path) return true
      path = dirname(path)
    }
  } catch {
    return false
  }
}

const base = [tmpdir(), homedir(), '/tmp'].find(trustedBase) ?? tmpdir()
// mkdtemp makes the directory 0700 and ours, as the host requires of the store's own directory.
const dir = mkdtempSync(join(base, 'agent-view-local-'))
copyFileSync(bundle, join(dir, 'pi-host.js'))
writeFileSync(join(dir, 'fake.js'), fakeModelProviderSource(apiKey))
const wrapper = "import './fake.js'\nawait import('./pi-host.js')\n"
writeFileSync(join(dir, 'wrapper.js'), wrapper)

const seed = randomBytes(32)
const identity = derivePiDeviceIdentity(seed)
const pairing = deriveLocalPiDevicePairing(seed, identity)
// Every state the host passed through, printed with HOST_NOT_READY so a lane that never gets a
// ready host says whether it ran, exited, or found its store held.
const states: string[] = []
const host = startPiHost({
  bundle: {
    path: join(dir, 'wrapper.js'),
    sha256: createHash('sha256').update(wrapper).digest('hex'),
  },
  dataDir: join(dir, 'data'),
  // The pinned host refuses a keyring until it knows the head the desktop accepted, as the shell
  // hands it (pi-device/index.ts).
  keyringHeadFile: join(dir, 'desktop-keyring-head.json'),
  port: hostPort,
  pairing,
  identity,
  onState: (state) => states.push(state),
})
const running = {
  workspaceId,
  hostOrigin: `http://127.0.0.1:${hostPort}`,
  pairing,
  identity,
  ready: () => host.ready(),
  recheck: () => host.recheck(),
}
const messagingKeys = new Map<string, string>()
const messagingFetch = (async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin !== 'https://api.telegram.org') return fetch(input, init)
  switch (url.pathname.split('/').at(-1)) {
    case 'getMe':
      return Response.json({
        ok: true,
        result: {
          id: 123456789,
          is_bot: true,
          username: 'adea_fixture_bot',
          can_join_groups: false,
        },
      })
    case 'getWebhookInfo':
      return Response.json({ ok: true, result: { url: '' } })
    case 'getUpdates':
      await Bun.sleep(125)
      return Response.json({ ok: true, result: [] })
    default:
      return Response.json({ ok: false }, { status: 400 })
  }
}) as typeof fetch

const agent = createLocalAgent({
  store: openLocalAgentStore(':memory:'),
  scope: () => ({ identity, pairing }),
  trustedTaskWorkspaceId: () => workspaceId,
  host: () => running,
  keyHost: () => running,
  fetchImpl: messagingFetch,
  authorizeMessaging: (id) => id === workspaceId,
  messagingSecrets: {
    get: (id) => messagingKeys.get(id),
    set: (id, token) => {
      messagingKeys.set(id, token)
    },
    delete: (id) => {
      messagingKeys.delete(id)
    },
  },
  machineKeys: createMachineProviderKeys({
    path: join(dir, 'machine-provider-keys.json'),
    key: () => deriveMachineProviderKeysKey(seed),
    newId: () => opaqueId('crd', Date.now()),
  }),
  // The shell admits a project call through its identity check; that check is not under test here.
  authorizeProjects: async () => () => undefined,
})

const stop = () => {
  agent.messaging?.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
process.on('SIGTERM', () => {
  stop()
  process.exit(0)
})

type Command = { command: string; args?: Record<string, unknown> }

/** The shell's own routing for the three commands (apps/desktop/shell/src/commands.ts). */
async function run({ command, args }: Command): Promise<unknown> {
  if (command === 'local_agent_request') {
    return agent.request({
      method: String(args?.method),
      path: String(args?.path),
      ...(args?.headers ? { headers: args.headers as Record<string, string> } : {}),
      ...(args?.body === undefined ? {} : { body: args.body }),
    })
  }
  if (command === 'local_agent_content') {
    const op = args?.op as 'seal' | 'open' | 'sealField' | 'openField'
    const input = Array.isArray(args?.args) ? args.args : []
    return (agent.content[op] as (...values: unknown[]) => Promise<unknown>)(...input)
  }
  if (command === 'local_agent_invoke') {
    return agent.invoke(
      args?.area as 'turns' | 'events' | 'models',
      String(args?.method),
      Array.isArray(args?.args) ? args.args : []
    )
  }
  throw new Error(`unsupported_command:${command}`)
}

Bun.serve({
  hostname: '127.0.0.1',
  port: sidecarPort,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/ready') return Response.json({ ready: host.ready() })
    if (url.pathname !== '/command' || request.method !== 'POST')
      return new Response(null, { status: 404 })
    try {
      return Response.json({ value: (await run((await request.json()) as Command)) ?? null })
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) })
    }
  },
})

for (let tries = 0; tries < 120 && !host.ready(); tries += 1)
  await new Promise((resolve) => setTimeout(resolve, 500))
if (!host.ready()) {
  console.error(
    `HOST_NOT_READY states=${states.join(',') || 'none'} exit=${String(host.lastExitCode?.())} reason=${host.notReadyReason?.() ?? 'none'}`
  )
  // The host writes its stderr (redacted) beside its store, which stop() deletes: show its tail so a
  // lane that never gets a ready host says why the host exited.
  const log = piHostLogPath(join(dir, 'data'))
  if (existsSync(log)) console.error(readFileSync(log, 'utf8').split('\n').slice(-40).join('\n'))
  stop()
  process.exit(1)
}
console.log('READY')
