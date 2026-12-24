// The product uses the released Node and the separately verified, app-owned
// read companion. No executable/path/operation is supplied by a renderer.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import type { createBoundRoamPilotPort } from '../local-agent/roam-pilot'
import { captureOutput, type Captured } from '../supervision/capture'
import { buildComponentEnv } from '../supervision/process-adapter'
import type { NativeRoamPerson } from './roam-identity-binding'
import type { openOwnedLocalRoamIdentityBinding } from './roam-identity-storage'
import { roamReleaseCommand, roamReleaseIdentity, type StagedRoamRelease } from './roam-release'

const FILES = [
  'companion.ts',
  'native-identity.ts',
  'native-reader.ts',
  'package.json',
  'reader.ts',
] as const
type CompanionFile = (typeof FILES)[number]

/** Supplied only by the trusted packaging owner, separate from vendor inventory. */
export type RoamReadCompanionDescriptor = Readonly<{
  sourceSha: string
  files: Readonly<Record<CompanionFile, string>>
}>

type ReadOptions = Parameters<typeof createBoundRoamPilotPort>[0]
type NativeReadPort = Pick<ReadOptions, 'discover' | 'readSelected'> &
  Pick<Parameters<typeof openOwnedLocalRoamIdentityBinding>[0], 'verifyNative'>

const INPUT_BYTES = 64 * 1024
const OUTPUT_BYTES = 2 * 1024 * 1024
const CHILD_TIMEOUT_MS = 12_000

type Request =
  | { kind: 'verify'; port: number; credential: string }
  | { kind: 'discover'; port: number; credential: string; nativeWorkspaceId: string }
  | {
      kind: 'page'
      port: number
      credential: string
      nativeWorkspaceId: string
      session: string
      query: unknown
    }

type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined

const hasKeys = (value: ObjectValue, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))

const bounded = (value: unknown, bytes: number): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= bytes

function identityOf(value: unknown): NativeRoamPerson | undefined {
  const person = object(value)
  if (
    !person ||
    !hasKeys(person, ['personId', 'signInId', 'owner']) ||
    !bounded(person.personId, 4096) ||
    !bounded(person.signInId, 4096) ||
    typeof person.owner !== 'boolean'
  ) {
    return undefined
  }
  return { personId: person.personId, signInId: person.signInId, owner: person.owner }
}

function replyOf(value: unknown, request: Request) {
  const response = object(value)
  if (
    !response ||
    response.kind !== 'available' ||
    !hasKeys(
      response,
      request.kind === 'verify' ? ['kind', 'identity'] : ['kind', 'identity', 'value']
    )
  ) {
    return undefined
  }
  const identity = identityOf(response.identity)
  if (!identity) return undefined
  return { identity, value: response.value }
}

function ownedPath(path: string, kind: 'file' | 'directory') {
  const stat = lstatSync(path)
  if (
    !process.getuid ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o022) !== 0 ||
    realpathSync(path) !== path ||
    (kind === 'file' ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())
  ) {
    throw new Error('unverified owner-controlled Roam path')
  }
  return stat
}

function companionCommand(
  release: StagedRoamRelease,
  descriptor: RoamReadCompanionDescriptor,
  platform: 'darwin' | 'linux'
): readonly [string, string] {
  roamReleaseIdentity(release)
  if (
    !isAbsolute(release.releaseRoot) ||
    !/^[a-f0-9]{40}$/.test(descriptor.sourceSha) ||
    !descriptor.files ||
    !hasKeys(descriptor.files, FILES)
  ) {
    throw new Error('unverified Roam read companion')
  }
  const root = resolve(release.releaseRoot)
  ownedPath(root, 'directory')
  const owner = release.layout === 'mac-payload' ? join(root, 'pi-roam') : root
  ownedPath(owner, 'directory')
  const directory = join(owner, 'adea-session-reader')
  ownedPath(directory, 'directory')
  if (readdirSync(directory).toSorted().join(',') !== FILES.join(',')) {
    throw new Error('unverified Roam read companion layout')
  }
  for (const file of FILES) {
    const path = join(directory, file)
    const stat = ownedPath(path, 'file')
    if (
      stat.size <= 0 ||
      stat.size > 256 * 1024 ||
      !/^[a-f0-9]{64}$/.test(descriptor.files[file]) ||
      createHash('sha256').update(readFileSync(path)).digest('hex') !== descriptor.files[file]
    ) {
      throw new Error('unverified Roam read companion file')
    }
  }
  const [node] = roamReleaseCommand(platform, root, release.layout)
  ownedPath(join(root, 'node'), 'directory')
  ownedPath(dirname(node), 'directory')
  ownedPath(node, 'file')
  return [node, join(directory, 'companion.ts')]
}

/** Backend-only, local read adapter. Caller must still own a current selected
 * host, live scope and verified workspace mapping. The native SDK performs all
 * same-link person/role/schema checks; this wrapper checks only the transport.
 */
export function createRoamReadCompanion(
  release: StagedRoamRelease,
  descriptor: RoamReadCompanionDescriptor
): NativeReadPort | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined
  const platform = process.platform
  // Keep the packaging owner's exact receipt rather than a mutable reference.
  let verified: RoamReadCompanionDescriptor
  let verifiedRelease: StagedRoamRelease
  try {
    verified = { sourceSha: descriptor.sourceSha, files: { ...descriptor.files } }
    verifiedRelease = structuredClone(release)
    companionCommand(verifiedRelease, verified, platform)
  } catch {
    return undefined
  }

  async function read(request: Request, signal: AbortSignal) {
    if (
      signal.aborted ||
      !Number.isInteger(request.port) ||
      request.port < 1 ||
      request.port > 65535 ||
      !bounded(request.credential, 16 * 1024) ||
      (request.kind !== 'verify' && !bounded(request.nativeWorkspaceId, 256)) ||
      (request.kind === 'page' && !bounded(request.session, 256))
    )
      return undefined
    try {
      const input = Buffer.from(JSON.stringify(request), 'utf8')
      let captured: Captured
      try {
        if (input.byteLength > INPUT_BYTES) return undefined
        // Recheck reviewed source bytes; no resolution via PATH, npm, the
        // renderer, the current working directory, or another user's install.
        const command = companionCommand(verifiedRelease, verified, platform)
        captured = await captureOutput(command, {
          cwd: dirname(command[1]),
          input,
          timeoutMs: CHILD_TIMEOUT_MS,
          maxBytes: OUTPUT_BYTES,
          signal,
          env: buildComponentEnv(process.env),
        })
      } finally {
        input.fill(0)
      }
      if (captured.exitCode !== 0 || signal.aborted) return undefined
      return replyOf(JSON.parse(captured.stdout), request)
    } catch {
      // This boundary carries native credentials and private transcript data.
      // Do not log failure output, input, command diagnostics, or parser errors.
      return undefined
    }
  }

  return {
    verifyNative: async (host, credential, signal) =>
      (await read({ kind: 'verify', port: host.port, credential }, signal))?.identity,
    discover: async (port, credential, nativeWorkspaceId, signal) => {
      const answer = await read({ kind: 'discover', port, credential, nativeWorkspaceId }, signal)
      const value = object(answer?.value)
      if (
        !answer ||
        !value ||
        value.kind !== 'sessions' ||
        !hasKeys(value, ['kind', 'value']) ||
        !Array.isArray(value.value)
      )
        return undefined
      return { identity: answer.identity, value: { kind: 'sessions', value: value.value } }
    },
    readSelected: async (port, credential, nativeWorkspaceId, session, query, signal) => {
      const answer = await read(
        { kind: 'page', port, credential, nativeWorkspaceId, session, query },
        signal
      )
      const value = object(answer?.value)
      if (!answer || !value) return undefined
      if (value.kind === 'invalid_query' && hasKeys(value, ['kind']))
        return { identity: answer.identity, value: { kind: 'invalid_query' } }
      const page = object(value.value)
      if (
        value.kind !== 'page' ||
        !hasKeys(value, ['kind', 'value']) ||
        !page ||
        !Array.isArray(page.items) ||
        typeof page.more !== 'boolean'
      )
        return undefined
      return { identity: answer.identity, value: { kind: 'page', value: value.value } }
    },
  }
}
