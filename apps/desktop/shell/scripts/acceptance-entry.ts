// Produce a distinct acceptance-only Bun Worker entry from the exact shell
// source. The production entry and configuration remain unchanged. The digest
// and single-occurrence checks deliberately fail closed when that source moves.
import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SOURCE_SHA256 = 'e574c28985e707882e7cbf8abc4acea5144e24993ce0dd5cd51e1dfe541dcda4'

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
  result = replaceExactlyOnce(
    result,
    'const bootCredentialStore = await resolveBootCredentialStore({\n  runtimeVersion: Bun.version,\n})',
    "const bootCredentialStore = { store: acceptancePorts.vault, degraded: true, reason: 'the OS credential store is unavailable' }"
  )
  // Sign-in and pasted usage keys stay in memory: acceptance never reads or writes the OS keyring.
  result = replaceExactlyOnce(
    result,
    'const authKeychain = await createPlatformKeychainPort({',
    'const authKeychain = Object.assign(acceptancePorts.authKeychain, { problem: null }, {'
  )
  result = replaceExactlyOnce(
    result,
    'const usageLimitKeys = await createPlatformKeychainPort({',
    'const usageLimitKeys = Object.assign(createAcceptanceMemoryKeychainPort(), { problem: null }, {'
  )
  // Acceptance has no chat-app bot or OS credential store: the messaging gateway stays off.
  result = replaceExactlyOnce(result, '  createSystemKeychainPort,\n', '')
  result = replaceExactlyOnce(
    result,
    `const messagingSecrets =
  process.platform === 'darwin'
    ? createSystemKeychainPort({ service: messagingService })
    : process.platform === 'linux'
      ? await createPlatformKeychainPort({
          service: messagingService,
          accounts: [MESSAGING_TOKENS_ACCOUNT],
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
`,
    'const messagingSecrets = undefined\n'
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
