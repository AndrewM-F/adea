import {
  formatSealedText,
  openSealedTexts,
  parseSealedText,
  SEALED_TEXT_PREFIX,
  type ReadableNames,
  type ReadableNamesPage,
  type ResealedNames,
  type SealedTextField,
} from '@adea-ai/types'

import type { createRelayContent } from '../relay-content'
import { ApiClientError, MachineNotConnectedError } from './errors'

type NamesContent = Pick<ReturnType<typeof createRelayContent>, 'openRecord' | 'sealRecord'>

/** How long "not yet" stands before Adea is asked again whether names can be sealed. */
const NOT_YET_MS = 5 * 60_000

/** The longest readable text of each field; Adea cannot check it once the text is sealed. */
const LIMITS: Readonly<Record<SealedTextField, number>> = {
  'channel-title': 120,
  'task-title': 200,
  'task-objective': 20_000,
  'task-follow-up': 200,
  'artifact-name': 255,
  'artifact-details': 32_768,
}

/** Names the workspaces this browser saw sealing, for the signed-in account. */
const KEPT = 'adea.sealed-names.v1'

function storedWorkspaces(): string[] {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(KEPT) ?? '[]')
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** A set of workspace ids that a reload keeps, where there is browser storage. */
function keptWorkspaces() {
  const memory = new Set<string>()
  return {
    has: (workspaceId: string) =>
      memory.has(workspaceId) || storedWorkspaces().includes(workspaceId),
    add(workspaceId: string) {
      if (memory.has(workspaceId)) return
      memory.add(workspaceId)
      try {
        const kept = storedWorkspaces()
        if (!kept.includes(workspaceId))
          globalThis.localStorage?.setItem(KEPT, JSON.stringify([...kept, workspaceId]))
      } catch {
        // Storage is full or refused: it holds until the reload.
      }
    },
  }
}

type SealText = (recordId: string, field: SealedTextField, text: string) => Promise<string>

/** One record's readable texts, each sealed for it. */
async function resealed(record: ReadableNames, seal: SealText): Promise<ResealedNames> {
  const { kind, id, version } = record
  if (kind === 'channel')
    return { kind, id, version, title: await seal(id, 'channel-title', record.title) }
  if (kind === 'artifact')
    return {
      kind,
      id,
      version,
      ...(record.filename === undefined
        ? {}
        : { filename: await seal(id, 'artifact-name', record.filename) }),
      ...(record.details === undefined
        ? {}
        : { details: await seal(id, 'artifact-details', JSON.stringify(record.details)) }),
    }
  return {
    kind,
    id,
    version,
    ...(record.title === undefined ? {} : { title: await seal(id, 'task-title', record.title) }),
    ...(record.objective === undefined
      ? {}
      : { objective: await seal(id, 'task-objective', record.objective) }),
    ...(record.followUps === undefined
      ? {}
      : {
          followUps: await Promise.all(
            record.followUps.map(async (entry) => ({
              id: entry.id,
              title: await seal(id, 'task-follow-up', entry.title),
            }))
          ),
        }),
  }
}

/**
 * This client's end of sealed names: conversation titles, task text and artifact names. A
 * workspace seals them once every machine in it runs a release that opens them, which Adea says
 * (`sealedNames`); until then they are written as before.
 */
export function createSealedNames(options: {
  content(workspaceId: string): NamesContent | undefined
  /** Whether the workspace lives on this machine alone, where nothing crosses Adea. */
  local(workspaceId: string): boolean
  /** Adea's answer to whether every machine of the workspace opens sealed names. */
  ready(workspaceId: string): Promise<boolean>
  now?: () => number
}) {
  const now = options.now ?? Date.now
  /** Workspaces seen to seal their names. It never goes back: a later "no" would undo privacy. */
  const sealing = keptWorkspaces()
  const notYet = new Map<string, number>()

  async function seals(workspaceId: string) {
    if (options.local(workspaceId)) return false
    if (sealing.has(workspaceId)) return true
    const asked = notYet.get(workspaceId)
    if (asked !== undefined && now() - asked < NOT_YET_MS) return false
    // A failed question fails the write: guessing could send a private name readable.
    const ready = await options.ready(workspaceId)
    if (ready) sealing.add(workspaceId)
    else notYet.set(workspaceId, now())
    return sealing.has(workspaceId)
  }

  return {
    /**
     * How to seal the names of one write, or undefined while the workspace writes them readable.
     * Rejects with `MachineNotConnectedError` when names are sealed and this session holds no key.
     */
    async sealer(workspaceId: string): Promise<SealText | undefined> {
      if (!(await seals(workspaceId))) return undefined
      const content = options.content(workspaceId)
      if (!content) throw new MachineNotConnectedError()
      return async (recordId, field, value) => {
        const text = value.trim()
        if (!text || text.length > LIMITS[field])
          throw new ApiClientError('Invalid request', 400, 'invalid_request')
        const { ckv, nonce, ciphertext } = await content.sealRecord(recordId, field, text)
        return formatSealedText({ field, recordId, ckv, nonce, ciphertext })
      }
    },

    /**
     * Seals the names Adea stored before the workspace began to: reads each page of them, seals
     * every text and puts it back. Nothing is written back that did not open again here first. It
     * does nothing while the workspace writes names readable, and answers how many records it did.
     */
    async sealStored(
      workspaceId: string,
      stored: Readonly<{
        read(after: string | null): Promise<ReadableNamesPage>
        write(records: readonly ResealedNames[]): Promise<number>
      }>
    ): Promise<number> {
      const seal = await this.sealer(workspaceId)
      if (!seal) return 0
      const sealed = async (recordId: string, field: SealedTextField, text: string) => {
        const value = await seal(recordId, field, text)
        const opened = await options
          .content(workspaceId)
          ?.openRecord(recordId, field, parseSealedText(value)!)
        if (opened !== text.trim()) throw new Error('SEALED_NAME_UNREADABLE')
        return value
      }
      let done = 0
      for (let after: string | null = null; ;) {
        const page = await stored.read(after)
        const records: ResealedNames[] = []
        for (const record of page.records)
          try {
            records.push(await resealed(record, sealed))
          } catch (error) {
            // A text over today's limit stays as it is, and holds nothing else up.
            if (!(error instanceof ApiClientError)) throw error
          }
        if (records.length > 0) done += await stored.write(records)
        if (page.next === null) return done
        after = page.next
      }
    },

    /** One of Adea's answers with the sealed names in it opened, or marked `unopened`. */
    async read<T>(path: string, text: string): Promise<T> {
      const answer = JSON.parse(text) as T
      if (!text.includes(SEALED_TEXT_PREFIX)) return answer
      const encoded = /^\/v1\/workspaces\/([^/?]+)/.exec(path)?.[1]
      return openSealedTexts(
        answer,
        encoded === undefined ? undefined : decodeURIComponent(encoded),
        (workspaceId, seal) => {
          const content = options.content(workspaceId)
          // Names sealed here once stay sealed, whatever Adea says about the machines later. Without
          // a key it says nothing: a restored workspace may have no machine and hold another's names.
          if (content) sealing.add(workspaceId)
          return content?.openRecord(seal.recordId, seal.field, seal)
        }
      )
    },
  }
}

/**
 * The id of a group's conversation, from the request that creates it: every participant's grant
 * names it, so the same request sent again must come to the same id. Adea derives the same one.
 */
export const groupChannelIdFor = (workspaceId: string, idempotencyKey: string) =>
  derivedId('group', workspaceId, idempotencyKey.trim())

/**
 * The id of the Task Adea records for a job a lead turn starts by itself. Its title is sealed for
 * the Task before Adea makes it, so both derive the id from the job.
 */
export const leadJobTaskIdFor = (workspaceId: string, delegationId: string) =>
  derivedId('lead-job', workspaceId, delegationId)

async function derivedId(kind: string, workspaceId: string, key: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${kind}\n${workspaceId}\n${key}`)
  )
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  )
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
