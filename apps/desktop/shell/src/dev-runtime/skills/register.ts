// Plugins › Skills over the Dev Runtime channel. Every operation here is a local read with no
// account behind it:
// - `dev.skills.installed`: the global skills on this machine (the current tab's list);
// - `dev.skills.inventory`: project and global skills with state, digests and provenance;
// - `dev.skills.search`: the replaceable keyword search (anonymous skills.sh today);
// - `dev.skills.preview`: a pinned look at a Git or local source before anything is installed;
// - `dev.skills.cancel`: stops a search or preview started with an `operationId`.
// `dev.skills.plan` and `dev.skills.apply` are declared in the registry and land with #276; until
// then the channel refuses them as unavailable. Authorization is the channel's own: these are
// ordinary host operations under `dev.harness.read`, with no registry of their own.
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'

import type {
  DevOperation,
  InstalledSkillsSnapshot,
  SkillInventorySnapshot,
  SkillScope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'

import { SkillError, toChannelError } from './errors'
import { inventorySkills } from './inventory'
import { MANAGED_SKILL_PATHS, OTHER_SKILL_PATHS, rulesFromUpstreamAgents } from './paths'
import { createSkillPreviewService, type SkillPreviewService } from './preview'
import { scanInstalledSkills } from './scan'
import { createSkillsShSearch, type SkillSearchProvider } from './search'
import { loadSkillsUpstream, type SkillsUpstream } from './upstream'

const CACHE_MS = 30_000
const OPERATIONS_MAX = 64

export function registerSkillsRuntime(
  input: Readonly<{
    authority: ChannelAuthority
    scan?: typeof scanInstalledSkills
    inventory?: typeof inventorySkills
    search?: SkillSearchProvider
    previews?: SkillPreviewService
    upstream?: () => Promise<SkillsUpstream>
    home?: string
    env?: Readonly<Record<string, string | undefined>>
    now?: () => number
  }>
): readonly DevOperation[] {
  const scan = input.scan ?? scanInstalledSkills
  const inventory = input.inventory ?? inventorySkills
  const now = input.now ?? Date.now
  const upstream = input.upstream ?? (() => loadSkillsUpstream())
  const search = input.search ?? createSkillsShSearch({ now })
  const previews = input.previews ?? createSkillPreviewService({ upstream, now })
  const home = input.home ?? homedir()
  const env = input.env ?? process.env

  let cached: { at: number; snapshot: Promise<InstalledSkillsSnapshot> } | undefined
  input.authority.registerCommandProvider('dev.skills.installed', async (command) => {
    devOperationDecoders['dev.skills.installed'].request(command.body)
    if (!cached || now() - cached.at > CACHE_MS) {
      const at = now()
      const snapshot = scan().then((skills) => ({
        skills,
        observedAt: new Date(at).toISOString(),
      }))
      cached = { at, snapshot }
      // A failed scan is not kept.
      snapshot.catch(() => {
        if (cached?.snapshot === snapshot) cached = undefined
      })
    }
    try {
      return await cached.snapshot
    } catch (error) {
      throw {
        code: 'unavailable',
        retryable: true,
        message: error instanceof Error ? error.message : 'skills could not be read',
      }
    }
  })

  // The first digest seen for each skill in this run. A skill that changes or appears after that
  // may not be what a running harness session loaded, so it reports `reload-required`.
  const firstSeen = new Map<string, string | undefined>()
  let baselineTaken = false
  const sessionLoad = (id: string, digest: string | undefined) => {
    if (!baselineTaken) {
      firstSeen.set(id, digest)
      return 'unknown' as const
    }
    return firstSeen.has(id) && firstSeen.get(id) === digest
      ? ('unknown' as const)
      : ('reload-required' as const)
  }
  const inventories = new Map<string, { at: number; snapshot: Promise<SkillInventorySnapshot> }>()
  input.authority.registerCommandProvider('dev.skills.inventory', async (command) => {
    const body = devOperationDecoders['dev.skills.inventory'].request(command.body) as {
      projectRoot?: string
      scopes: SkillScope[]
      refresh?: boolean
    }
    const scopes = [...new Set(body.scopes)].toSorted()
    if (scopes.length === 0) throw toChannelError(new SkillError('unsafe-path', 'choose a scope'))
    if (
      body.projectRoot !== undefined &&
      (!isAbsolute(body.projectRoot) || body.projectRoot.split(/[\\/]/).includes('..'))
    )
      throw toChannelError(
        new SkillError('unsafe-path', 'the project folder must be an absolute path')
      )
    const key = `${body.projectRoot ?? ''}\0${scopes.join(',')}`
    const known = inventories.get(key)
    if (body.refresh || !known || now() - known.at > CACHE_MS) {
      const rules = await upstream()
        .then((skills) => [
          ...MANAGED_SKILL_PATHS,
          ...OTHER_SKILL_PATHS,
          ...rulesFromUpstreamAgents(skills.getSupportedAgents(), home),
        ])
        .catch(() => undefined)
      const snapshot = inventory({
        scopes,
        ...(body.projectRoot ? { projectRoot: body.projectRoot } : {}),
        home,
        env,
        ...(rules ? { rules } : {}),
        sessionLoad,
        now,
      }).then((result) => {
        baselineTaken = true
        return result
      })
      inventories.set(key, { at: now(), snapshot })
      while (inventories.size > 16) inventories.delete(inventories.keys().next().value!)
      snapshot.catch(() => {
        if (inventories.get(key)?.snapshot === snapshot) inventories.delete(key)
      })
    }
    try {
      return await inventories.get(key)!.snapshot
    } catch (error) {
      throw toChannelError(error)
    }
  })

  // Cancellable work by the caller's operation id.
  const running = new Map<string, AbortController>()
  const cancellable = async <T>(
    operationId: string | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ) => {
    const controller = new AbortController()
    if (operationId) {
      if (running.has(operationId) || running.size >= OPERATIONS_MAX)
        throw toChannelError(new SkillError('conflict', 'that operation is already running'))
      running.set(operationId, controller)
    }
    try {
      return await run(controller.signal)
    } catch (error) {
      throw toChannelError(error)
    } finally {
      if (operationId && running.get(operationId) === controller) running.delete(operationId)
    }
  }

  input.authority.registerCommandProvider('dev.skills.search', async (command) => {
    const body = devOperationDecoders['dev.skills.search'].request(command.body) as {
      query: string
      limit?: number
      operationId?: string
    }
    return cancellable(body.operationId, async (signal) => {
      const page = await search.search(body.query, { limit: body.limit ?? 10, signal })
      return {
        query: body.query,
        provider: search.id,
        results: page.results,
        cached: page.cached,
        observedAt: new Date(now()).toISOString(),
      }
    })
  })

  input.authority.registerCommandProvider('dev.skills.preview', async (command) => {
    const body = devOperationDecoders['dev.skills.preview'].request(command.body) as {
      source: string
      ref?: string
      operationId?: string
    }
    return cancellable(body.operationId, (signal) =>
      previews.preview({ source: body.source, ...(body.ref ? { ref: body.ref } : {}), signal })
    )
  })

  input.authority.registerCommandProvider('dev.skills.cancel', async (command) => {
    const body = devOperationDecoders['dev.skills.cancel'].request(command.body) as {
      operationId: string
    }
    const controller = running.get(body.operationId)
    controller?.abort()
    return { operationId: body.operationId, cancelled: controller !== undefined }
  })

  return [
    'dev.skills.installed',
    'dev.skills.inventory',
    'dev.skills.search',
    'dev.skills.preview',
    'dev.skills.cancel',
  ]
}
