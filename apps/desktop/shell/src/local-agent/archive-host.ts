// Keeps this machine's old conversations readable: takes a closed copy of the conversation store and
// serves it through the read-only archive reader. It needs no network, account or agent host, and
// uses none of the live conversation service. The store itself is never written, moved or deleted.
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import {
  deriveContentKey,
  openContent,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import { isSealedMessageBody } from '../../../../../packages/types/src/index'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import { createLegacyArchiveReader, legacyArchiveUnavailable } from './legacy-archive'
import type { ProjectConversationAccess } from './project-conversations'
import type { LocalAgentRequest, LocalAgentResponse } from './service'
import { archiveDigest, localAgentStorePath, openLocalAgentStore } from './store'

type Copy = Readonly<{ path: string; sha256: string }>
type CopyRecord = Readonly<{ source: string; file: string; sha256: string }>

const COPY = /^conversations-[0-9a-f-]{36}\.sqlite$/

/** Changes whenever the store does, including writes that are still only in its log. An empty log
 * holds none: reading the store leaves one behind. */
function stampOf(store: string): string {
  return [store, `${store}-wal`]
    .map((path) => {
      const file = statSync(path, { throwIfNoEntry: false })
      return file?.size ? `${file.size}:${file.mtimeMs}` : '-'
    })
    .join('|')
}

function readRecord(path: string): CopyRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<CopyRecord>
    return typeof value.source === 'string' &&
      typeof value.sha256 === 'string' &&
      typeof value.file === 'string' &&
      COPY.test(value.file)
      ? { source: value.source, file: value.file, sha256: value.sha256 }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The current closed copy of `store` in `folder`, made only when there is none or the store has
 * changed since. A copy brought up to the present layout is also how a store from an older Adea
 * becomes readable. Undefined when this machine has no old conversations.
 */
function archiveCopy(store: string, folder: string): Copy | undefined {
  if (!existsSync(store)) return undefined
  const index = join(folder, 'archive.json')
  const source = stampOf(store)
  const kept = readRecord(index)
  if (kept?.source === source && existsSync(join(folder, kept.file)))
    return { path: join(realpathSync(folder), kept.file), sha256: kept.sha256 }

  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = `conversations-${randomUUID()}.sqlite`
  const path = join(realpathSync(folder), file)
  try {
    const live = new Database(store, { readonly: true })
    try {
      live.exec('PRAGMA busy_timeout = 2000')
      live.query('VACUUM INTO ?').run(path)
    } finally {
      live.close()
    }
    chmodSync(path, 0o600)
    openLocalAgentStore(path).close()
    const copy = new Database(path)
    try {
      // One file with nothing beside it, which reading can never change.
      copy.exec('PRAGMA journal_mode = DELETE')
    } finally {
      copy.close()
    }
    chmodSync(path, 0o400)
    const sha256 = archiveDigest(path)
    const next = join(folder, `archive-${randomUUID()}.json`)
    writeFileSync(next, JSON.stringify({ source, file, sha256 } satisfies CopyRecord), {
      mode: 0o600,
    })
    renameSync(next, index)
    // Only copies made here: the store they came from still holds everything.
    for (const name of readdirSync(folder)) {
      if (COPY.test(name) && name !== file) rmSync(join(folder, name), { force: true })
    }
    return { path, sha256 }
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true })
    throw error
  }
}

export type LegacyArchiveHost = Readonly<{
  request(request: LocalAgentRequest): Promise<LocalAgentResponse>
  /** Looks at the store again at the next read, after the old conversations may have changed. */
  refresh(): void
}>

/**
 * Serves the old conversations to this machine's owner. Text is opened here, with the key this
 * device already holds, because nothing else that could open it stays once the live service is gone.
 */
export function createLegacyArchiveHost(
  options: Readonly<{
    store: string
    folder: string
    /** This device's content key seed and the workspace its conversations were sealed for. */
    content: () => Readonly<{ seed: Uint8Array; workspaceId: string }>
    /** Refuses a workspace the owner cannot read now, such as one that is being removed. */
    assertReadable: (workspaceId: string) => void
    /** The owner's own project scope; refused, project conversations stay hidden. */
    projects: (workspaceId: string) => Promise<ProjectConversationAccess>
    log?: (line: string) => void
  }>
): LegacyArchiveHost {
  let copy: Copy | undefined
  let looked = false
  const keys = new Map<number, Promise<ContentKey>>()

  const current = () => {
    if (!looked) {
      copy = archiveCopy(options.store, options.folder)
      looked = true
    }
    return copy
  }

  async function text(sealed: unknown): Promise<string | null> {
    if (!isSealedMessageBody(sealed)) return null
    const { ckv, nonce, ciphertext, ...binding } = sealed
    try {
      let key = keys.get(ckv)
      if (!key) {
        const { seed, workspaceId } = options.content()
        key = deriveContentKey(seed, workspaceId, ckv)
        keys.set(ckv, key)
      }
      return await openContent(await key, binding, { ckv, nonce, ciphertext })
    } catch {
      return null
    }
  }

  /** Adds `text` to each message: what it says, or null when it was deleted or does not open. */
  async function opened(value: unknown): Promise<unknown> {
    if (typeof value !== 'object' || value === null) return value
    if ('messages' in value && Array.isArray(value.messages))
      return { ...value, messages: await Promise.all(value.messages.map(withText)) }
    return 'sender' in value ? withText(value) : value
  }
  const withText = async (message: object & { bodySealed?: unknown }) => {
    const { bodySealed, ...rest } = message
    return { ...rest, text: await text(bodySealed) }
  }

  return {
    refresh: () => {
      looked = false
    },
    async request(request) {
      let workspaceId: string
      try {
        workspaceId = decodeURIComponent(request.path.split(/[?#]/, 1)[0]!.split('/')[3] ?? '')
        options.assertReadable(workspaceId)
      } catch {
        return { handled: true, status: 403, body: { code: 'archive_unavailable' } }
      }
      let source: Copy | undefined
      try {
        source = current()
      } catch {
        options.log?.('local agent: old conversations could not be copied for reading')
        return legacyArchiveUnavailable()
      }
      if (!source) return { handled: true, status: 404, body: { code: 'not_found' } }

      const admitted = await options.projects(workspaceId).catch(() => undefined)
      const scope = admitted?.scope ?? { accountId: '', workspaceId, runtimeNodeId: '' }
      const answer = await createLegacyArchiveReader(
        {
          path: source.path,
          snapshotSha256: source.sha256,
          scope,
          contentWorkspaceId: options.content().workspaceId,
        },
        async ({ snapshotSha256 }) => ({
          scope,
          snapshotSha256,
          assertCurrent: () => {
            options.assertReadable(workspaceId)
            admitted?.assertCurrent()
          },
        })
      ).request(request)
      const exported = /\/archive-export(?:\?|$)/.test(request.path)
      if (!answer.handled || answer.status !== 200 || exported) return answer
      const { source: from, value } = answer.body as { source: string; value: unknown }
      return { handled: true, status: 200, body: { source: from, value: await opened(value) } }
    },
  }
}

/** The archive of this machine's own conversations, opened with this device's key alone. */
export function createDeviceLegacyArchive(
  options: Readonly<{ dataDir: string; credentialStore: VaultKeyStore }> &
    Pick<Parameters<typeof createLegacyArchiveHost>[0], 'assertReadable' | 'projects' | 'log'>
): LegacyArchiveHost {
  const { dataDir, credentialStore, ...rest } = options
  let content: Readonly<{ seed: Uint8Array; workspaceId: string }> | undefined
  return createLegacyArchiveHost({
    ...rest,
    store: localAgentStorePath(dataDir),
    folder: join(dataDir, 'local-agent', 'archive'),
    content: () => {
      if (!content) {
        const seed = loadPiDeviceSeed(credentialStore)
        const identity = derivePiDeviceIdentity(seed)
        content = {
          seed: Buffer.from(identity.contentKeySeed, 'base64url'),
          workspaceId: deriveLocalPiDevicePairing(seed, identity).controlPlaneWorkspaceId,
        }
      }
      return content
    },
  })
}
