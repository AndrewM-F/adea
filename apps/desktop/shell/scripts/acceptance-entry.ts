// Produce a distinct acceptance-only Bun Worker entry from the exact shell
// source. The production entry and configuration remain unchanged. The digest
// and single-occurrence checks deliberately fail closed when that source moves.
import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SOURCE_SHA256 = 'd1366baa112cd33a6219c8c9e71d59882fd24db32a839c9f07c80fa1a0e1951f'

function replaceExactlyOnce(source: string, before: string, after: string): string {
  const at = source.indexOf(before)
  if (at < 0 || source.indexOf(before, at + before.length) >= 0) {
    throw new Error('acceptance entry source anchor is missing or ambiguous')
  }
  return source.slice(0, at) + after + source.slice(at + before.length)
}

export function acceptanceEntryFrom(source: string): string {
  if (createHash('sha256').update(source).digest('hex') !== SOURCE_SHA256) {
    throw new Error('acceptance shell source digest mismatch')
  }
  let result = replaceExactlyOnce(
    source,
    'const CLIENT_ROOT =',
    'const acceptancePorts = createAcceptancePorts()\n\nconst CLIENT_ROOT ='
  )
  // The installed acceptance worker remains a separate build and must never use
  // the receipt-anchored Roam owner or its accountless qualification port.
  result = replaceExactlyOnce(
    result,
    'const roamQualificationRequested = packagedRoamQualificationRequested()',
    "if (packagedRoamQualificationRequested()) throw new Error('Roam packaging qualification cannot run as installed acceptance')\nconst roamQualificationRequested = false"
  )
  result = replaceExactlyOnce(
    result,
    `const bootCredentialStore =
  agentOwner === 'roam'
    ? {
        store: createUnavailableVaultKeyStore(),
        degraded: true,
        reason: UNAVAILABLE_CREDENTIAL_STORE_REASON,
        problem: null,
      }
    : await resolveBootCredentialStore({
        runtimeVersion: Bun.version,
        namedSecretServices: [APP_SECRETS_SERVICE, APP_SOURCE_TOKEN_SERVICE],
      })`,
    "const bootCredentialStore = { store: acceptancePorts.vault, degraded: true, reason: 'the OS credential store is unavailable', problem: null }"
  )
  // Sign-in and pasted usage keys stay in memory: acceptance never reads or writes the OS keyring.
  result = replaceExactlyOnce(
    result,
    `const authKeychain =
  agentOwner === 'roam'
    ? accountlessQualificationKeychain()
    : await createPlatformKeychainPort({
        keyringProblem: bootCredentialStore.problem,
        onWriteFailure: (problem) =>
          shellLog(\`desktop shell: the OS keyring refused a sign-in write (\${problem})\`),
      })`,
    'const authKeychain = Object.assign(acceptancePorts.authKeychain, { problem: null })'
  )
  result = replaceExactlyOnce(
    result,
    `function openUsageLimitKeys() {
  return createPlatformKeychainPort({
    service: isolatedCredentialServiceName('com.adea.usage-limits', ACTIVE_DESKTOP_PROFILE),
    // The retired ones only so their leftover secrets can be deleted below.
    accounts: [...USAGE_LIMIT_PROVIDERS, ...RETIRED_USAGE_KEYS],
    keyringProblem: bootCredentialStore.problem,
    onWriteFailure: (problem) =>
      shellLog(\`desktop shell: the OS keyring refused a usage key write (\${problem})\`),
  })
}`,
    'const openUsageLimitKeys = async () => Object.assign(createAcceptanceMemoryKeychainPort(), { problem: null })'
  )
  // Acceptance has no chat-app bot or OS credential store: the messaging gateway stays off.
  result = replaceExactlyOnce(result, '  createSystemKeychainPort,\n', '')
  result = replaceExactlyOnce(
    result,
    `async function createLegacyMessagingSecrets() {
  return process.platform === 'darwin'
    ? createSystemKeychainPort({ service: messagingService })
    : process.platform === 'linux'
      ? await createPlatformKeychainPort({
          service: messagingService,
          accounts: [MESSAGING_TOKENS_ACCOUNT],
          keyringProblem: bootCredentialStore.problem,
          onWriteFailure: (problem) =>
            shellLog(\`desktop shell: the OS keyring refused a messaging token write (\${problem})\`),
        }).then((port) => {
          if (port.problem === null) return createMessagingTokenStore(port)
          shellLog(
            \`desktop shell: messaging is off, the OS keyring is unavailable (\${port.problem})\`
          )
          return undefined
        })
      : undefined
}`,
    'const createLegacyMessagingSecrets = async () => undefined'
  )
  // Links to agents that live with a provider keep their keys in memory too.
  result = replaceExactlyOnce(
    result,
    `createExternalAgentSecrets(
        isolatedCredentialServiceName('com.adea.desktop.external-agents', ACTIVE_DESKTOP_PROFILE),
        shellLog,
        bootCredentialStore.problem
      )`,
    'Promise.resolve(createAcceptanceMemoryKeychainPort())'
  )
  result = replaceExactlyOnce(
    result,
    'const baseInvoke = createCommandSurface(DATA_DIR, {',
    'const baseInvoke = createCommandSurface(DATA_DIR, {\n  authKeychain: acceptancePorts.authKeychain,'
  )
  result = replaceExactlyOnce(
    result,
    'if (nativeAcceptanceProfile) {\n  const view = nativeWindow.webview',
    'if (nativeAcceptanceProfile) {\n  const view = nativeWindow.webview\n  await requireNativeAcceptanceWKStore(view.id)'
  )
  result = replaceExactlyOnce(
    result,
    'proxyCloudRequest(forwarded, CLOUD_ORIGIN, SHELL_ORIGIN)',
    'acceptanceCloudProxyRequest(forwarded, CLOUD_ORIGIN, SHELL_ORIGIN)'
  )
  result = replaceExactlyOnce(
    result,
    'const PORT = Number(process.env.ADEA_SHELL_PORT ?? installerQualificationPort() ?? 4789)',
    'const PORT = acceptanceShellPort(process.env.ADEA_SHELL_PORT)'
  )
  // Every acceptance response carries its own policy, so none is sent before the boot has finished.
  result = replaceExactlyOnce(
    result,
    'if (!CLIENT_DEV_ORIGIN && (!booted || url.pathname === BOOT_LAUNCH_PATH)) {',
    'if (false) {'
  )
  result = replaceExactlyOnce(
    result,
    'return serveDesktopClient(request, CLIENT_ROOT, injectBridge)',
    'return restrictAcceptanceClientResponse(await serveDesktopClient(request, CLIENT_ROOT, injectBridge), PORT)'
  )
  result = replaceExactlyOnce(
    result,
    'async function invoke(\n  cmd: string,\n  args?: Record<string, unknown>,\n  caller?: ChannelIdentity\n): Promise<BridgeResult> {',
    'async function invokeProduction(\n  cmd: string,\n  args?: Record<string, unknown>,\n  caller?: ChannelIdentity\n): Promise<BridgeResult> {'
  )
  result = replaceExactlyOnce(
    result,
    'const gateway = createChannelGateway({\n  authority,\n  invoke,\n  shellOrigin: SHELL_ORIGIN,\n})',
    'const invoke = createAcceptanceInvoke(invokeProduction)\nconst gateway = createChannelGateway({\n  authority,\n  invoke,\n  shellOrigin: SHELL_ORIGIN,\n})'
  )
  for (const anchor of [
    '  assertCommandAllowed: (command) => {',
    '  authorizeCommand: async (command) => {',
  ]) {
    result = replaceExactlyOnce(
      result,
      anchor,
      anchor +
        "\n    if (!acceptanceDevCommandAllowed(command)) throw new Error('Dev Runtime unavailable in installed acceptance')"
    )
  }
  return (
    "import { acceptanceShellPort, restrictAcceptanceClientResponse } from '../acceptance/browser-policy'\n" +
    "import { acceptanceCloudProxyRequest } from '../acceptance/cloud-proxy'\n" +
    "import { createAcceptanceInvoke, acceptanceDevCommandAllowed } from '../acceptance/command-surface'\n" +
    "import { createAcceptancePorts } from '../acceptance/ports'\n" +
    "import { createMemoryKeychainPort as createAcceptanceMemoryKeychainPort } from '../desktop-auth-store'\n" +
    "import { requireNativeAcceptanceWKStore } from '../acceptance/native-guard'\n" +
    result
  )
}

// Called only in an owned disposable build checkout. Exclusive creation keeps
// a prior candidate intact; no production entry or configuration is modified.
/** The generated pair of files an owned acceptance checkout starts from. */
export interface AcceptanceEntryFiles {
  readonly bootstrap: string
  readonly worker: string
}

export function writeAcceptanceEntry(shellRoot: string): AcceptanceEntryFiles {
  const source = readFileSync(join(shellRoot, 'src/bun/index.ts'), 'utf8')
  const worker = join(shellRoot, 'src/bun/acceptance-worker.generated.ts')
  const bootstrap = join(shellRoot, 'src/bun/acceptance.generated.ts')
  const contents = acceptanceEntryFrom(source)
  // The bootstrap has no static shell imports: the Worker can start before
  // native CEF initialization, so it waits before importing any shell code.
  const entry =
    "import { requireNativeAcceptanceCapability } from '../acceptance/native-guard'\n" +
    'await requireNativeAcceptanceCapability()\n' +
    "await import('./acceptance-worker.generated')\n"
  writeFileSync(worker, contents, { flag: 'wx', mode: 0o600 })
  try {
    writeFileSync(bootstrap, entry, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    unlinkSync(worker)
    throw error
  }
  return { bootstrap, worker }
}
