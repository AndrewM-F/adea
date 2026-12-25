import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { canonicalGitRemoteKey } from '../../../../../../packages/types/src/project-folders'
import {
  PEER_PLACEMENT_MAX_PRESSURE,
  PEER_PLACEMENT_MAX_QUEUE,
  PEER_PLACEMENT_PREPARING_WEIGHT,
} from '../../../../../../packages/types/src/peer-dev'
import {
  readMachineStats,
  readMacMemoryFree,
  type MachineStats,
} from '../resources/machine-inventory'
import { runGit } from '../worktrees/git-run'
import { identityOfPath, sameIdentity } from '../worktrees/identity'
import type { WorktreeRecord } from '../worktrees/service'

type PlacementCheckout = Pick<
  WorktreeRecord,
  'canonicalRoot' | 'rootIdentity' | 'version' | 'generation'
> & { gitCommonDirIdentity: WorktreeRecord['rootIdentity'] }

type PlacementInput = {
  checkout(worktreeId: string): PlacementCheckout | undefined
  modes(): Promise<readonly ('local' | 'worktree' | 'sandbox')[]>
  readyHarnesses(): readonly string[]
  activity(): Readonly<{ active: number; preparing: number }>
  machineStats?: (root: string) => MachineStats
  start?(
    worktreeId: string,
    mode: PlacementMode,
    commit: string,
    operationId: string,
    granted: () => boolean
  ): Promise<Answer>
}

type PlacementMode = Awaited<ReturnType<PlacementInput['modes']>>[number]

type StartProof = Readonly<{
  generation: number
  fingerprint: string
  mode: PlacementMode
  harness?: string
  platform?: string
  arch?: string
  operationId: string
}>

type Answer = Readonly<{ status: number; body: unknown }>

export function parsePlacementStart(body: Record<string, unknown>) {
  if (
    Object.keys(body).some(
      (key) =>
        ![
          'worktreeId',
          'generation',
          'fingerprint',
          'mode',
          'harness',
          'platform',
          'arch',
          'operationId',
        ].includes(key)
    )
  )
    return undefined
  const { worktreeId, generation, fingerprint, mode, harness, platform, arch, operationId } = body
  const optionalToken = (value: unknown) =>
    value === undefined || (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value))
  if (
    typeof worktreeId !== 'string' ||
    worktreeId.length < 1 ||
    worktreeId.length > 256 ||
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(fingerprint) ||
    (mode !== 'local' && mode !== 'worktree' && mode !== 'sandbox') ||
    !optionalToken(harness) ||
    !optionalToken(platform) ||
    !optionalToken(arch) ||
    typeof operationId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId)
  )
    return undefined
  return {
    worktreeId,
    generation,
    fingerprint,
    mode,
    operationId,
    ...(typeof harness === 'string' ? { harness } : {}),
    ...(typeof platform === 'string' ? { platform } : {}),
    ...(typeof arch === 'string' ? { arch } : {}),
  } satisfies StartProof & { worktreeId: string }
}

const GIT_OPTIONS = { timeoutMs: 2_000, maxOutputBytes: 8192 }

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// Reuse Adea's canonical GitHub identity on the public service. On other servers, keep the
// protocol, port and path case so separate Git endpoints can never alias through normalization.
function placementOrigin(value: string): string | undefined {
  if (!value || value.length > 2048 || /[\s\\]/.test(value)) return undefined
  const scp = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_./-]+)$/.exec(value)
  try {
    const url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : value)
    if (
      (url.protocol !== 'ssh:' && url.protocol !== 'https:') ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\/?$/.test(url.pathname)
    )
      return undefined
    if (
      url.hostname === 'github.com' &&
      (url.port === '' || (url.protocol === 'ssh:' && url.port === '22')) &&
      (url.protocol !== 'ssh:' || url.username === 'git')
    )
      return canonicalGitRemoteKey(url.href)
    // SSH usernames can designate separate repositories on a generic server.
    // Refuse user-bearing HTTPS URLs so credentials never become identity input.
    if (url.protocol === 'https:' && url.username) return undefined
    return `${url.protocol}//${url.username ? `${url.username}@` : ''}${url.host}${url.pathname}`
  } catch {
    return undefined
  }
}

function usedPermille(total: number | undefined, free: number | undefined): number | undefined {
  if (!total || free === undefined || !Number.isFinite(total) || !Number.isFinite(free))
    return undefined
  if (total < 0 || free < 0 || free > total) return undefined
  return Math.round((1 - free / total) * 1000)
}

export function createPlacementObserver(input: PlacementInput) {
  const readStats = input.machineStats ?? readMachineStats
  let pending = 0
  // A Worktree start can be awaiting its checkout before the session registry sees it.
  let reservedStarts = 0
  return async (
    worktreeId: string,
    granted: () => boolean,
    proof?: StartProof
  ): Promise<Answer> => {
    if (pending >= 4) return { status: 429, body: { code: 'busy' } }
    pending += 1
    try {
      const checkout = input.checkout(worktreeId)
      if (!checkout || realpathSync(checkout.canonicalRoot) !== checkout.canonicalRoot)
        return { status: 404, body: { code: 'checkout_unavailable' } }
      const cwd = checkout.canonicalRoot
      if (
        !sameIdentity(identityOfPath(cwd), checkout.rootIdentity) ||
        !sameIdentity(identityOfPath(join(cwd, '.git')), checkout.gitCommonDirIdentity)
      )
        return { status: 404, body: { code: 'checkout_unavailable' } }
      const observedAt = new Date().toISOString()
      const statsBefore = readStats(cwd)
      const opts = { cwd, ...GIT_OPTIONS }
      const [origin, branch, top, modes, macMemoryFree] = await Promise.all([
        runGit(['config', '--local', '--get-all', 'remote.origin.url'], opts),
        runGit(
          [
            '-c',
            'core.fsmonitor=false',
            'status',
            '--porcelain=v2',
            '--branch',
            '--untracked-files=normal',
            '--ignore-submodules=none',
            '-z',
          ],
          opts
        ).catch((error) => {
          // More changes than the answer holds: the checkout is not clean, whatever they are.
          if ((error as { code?: unknown }).code === 'limit_exceeded') return undefined
          throw error
        }),
        runGit(['rev-parse', '--show-toplevel', '--git-common-dir'], opts),
        input.modes(),
        input.machineStats ? undefined : readMacMemoryFree(),
        delay(150),
      ])
      if (!branch) return { status: 409, body: { code: 'checkout_not_equivalent' } }
      const status = branch.stdout.split('\0').filter(Boolean)
      const head = status.find((entry) => entry.startsWith('# branch.head '))?.slice(14)
      const oid = status.find((entry) => entry.startsWith('# branch.oid '))?.slice(13)
      const remote = placementOrigin(origin.stdout.trim())
      const [topLevel, commonDir, ...extraPaths] = top.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
      if (top.exitCode !== 0 || !topLevel || !commonDir || extraPaths.length !== 0)
        return { status: 409, body: { code: 'checkout_not_equivalent' } }
      // Older supported Git releases report a repository-relative common directory.
      const commonPath = resolve(cwd, commonDir)
      if (
        origin.exitCode !== 0 ||
        branch.exitCode !== 0 ||
        realpathSync(topLevel) !== cwd ||
        !sameIdentity(identityOfPath(realpathSync(commonPath)), checkout.gitCommonDirIdentity) ||
        status.some((entry) => !entry.startsWith('# ')) ||
        !remote ||
        !head ||
        head === '(detached)' ||
        !oid ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)
      )
        return { status: 409, body: { code: 'checkout_not_equivalent' } }

      const current = input.checkout(worktreeId)
      if (
        !current ||
        current.version !== checkout.version ||
        current.generation !== checkout.generation ||
        current.canonicalRoot !== cwd ||
        !sameIdentity(identityOfPath(cwd), checkout.rootIdentity) ||
        !sameIdentity(identityOfPath(realpathSync(commonPath)), current.gitCommonDirIdentity)
      )
        return { status: 409, body: { code: 'checkout_changed' } }
      if (!granted()) return { status: 403, body: { code: 'placement_grant_required' } }

      const stats = readStats(cwd)
      const before = statsBefore.cpuTimes
      const after = stats.cpuTimes
      const activity = input.activity()
      const body = {
        observedAt,
        checkout: {
          id: worktreeId,
          generation: checkout.generation,
          fingerprint: digest([remote, head, oid]),
        },
        platform: process.platform,
        arch: process.arch,
        modes,
        readyHarnesses: input.readyHarnesses().slice(0, 64),
        activity: { active: activity.active, preparing: activity.preparing + reservedStarts },
        pressure: {
          cpu:
            before && after
              ? usedPermille(after.total - before.total, after.idle - before.idle)
              : undefined,
          memory: usedPermille(stats.memoryTotalBytes, macMemoryFree ?? stats.memoryFreeBytes),
          disk: usedPermille(stats.disk?.totalBytes, stats.disk?.freeBytes),
        },
      }
      if (!proof) return { status: 200, body }

      if (!input.start) return { status: 503, body: { code: 'placement_unavailable' } }
      if (
        proof.generation !== body.checkout.generation ||
        proof.fingerprint !== body.checkout.fingerprint
      )
        return { status: 409, body: { code: 'checkout_changed' } }
      if (
        !body.modes.includes(proof.mode) ||
        (proof.platform && proof.platform !== body.platform) ||
        (proof.arch && proof.arch !== body.arch) ||
        (proof.harness &&
          (proof.mode === 'sandbox' || !body.readyHarnesses.includes(proof.harness)))
      )
        return { status: 409, body: { code: 'placement_capability_changed' } }
      const { cpu, memory, disk } = body.pressure
      if (
        cpu === undefined ||
        memory === undefined ||
        disk === undefined ||
        Math.max(cpu, memory, disk) >= PEER_PLACEMENT_MAX_PRESSURE ||
        body.activity.active + (body.activity.preparing + 1) * PEER_PLACEMENT_PREPARING_WEIGHT >
          PEER_PLACEMENT_MAX_QUEUE
      )
        return { status: 429, body: { code: 'busy' } }
      reservedStarts += 1
      try {
        return await input.start(worktreeId, proof.mode, oid, proof.operationId, granted)
      } finally {
        reservedStarts -= 1
      }
    } catch {
      return { status: 503, body: { code: 'placement_unavailable' } }
    } finally {
      pending -= 1
    }
  }
}
