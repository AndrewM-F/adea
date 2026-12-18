// The provenance of a checkout.
//
// A receipt that names a commit is only reproducible when it also names the
// tree it was produced from and says whether that tree was clean. The
// provenance is read from the checkout itself, so it cannot drift away from
// it, and a receipt that carries no provenance is refused rather than
// believed.

import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'

import { hostSync, runHostSync } from '../../tooling/host-effect.ts'

/** The provenance a checkout reports, before any of it is trusted. */
export type CheckoutProvenance = {
  readonly sha: string
  /** Null when the tree could not be read at all. */
  readonly dirty: boolean | null
  readonly source: string
}

/** A provenance that names exactly one reproducible commit. */
export type ReproducibleProvenance = {
  readonly sha: string
  readonly dirty: false
  readonly source: string
}

/** Runs one git command in a checkout and returns its output. */
export type ProvenanceRunner = (root: string, args: readonly string[]) => string

/** The fields a provenance record may carry, none of them trusted yet. */
type UnverifiedProvenance = {
  readonly sha?: unknown
  readonly dirty?: unknown
  readonly source?: unknown
}

/** True when the value can carry provenance fields at all. */
function isProvenanceRecord(value: unknown): value is UnverifiedProvenance {
  return typeof value === 'object' && value !== null
}

/** Runs one git command in a checkout and returns its output. */
function defaultRunner(root: string, args: readonly string[]): string {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })
  if (result.error || result.status !== 0) {
    throw new Error('the checkout provenance could not be read')
  }
  return (result.stdout ?? '').trim()
}

/**
 * Reads the provenance of a checkout.
 *
 * The commit is the exact tree the run happened in, the dirty flag says
 * whether that tree still had uncommitted changes, and the source names the
 * ref the run was made from.
 */
export const readCheckoutProvenanceEffect = (
  root: string,
  run: ProvenanceRunner = defaultRunner
): Effect.Effect<CheckoutProvenance> =>
  Effect.gen(function* () {
    const sha = yield* hostSync(() => run(root, ['rev-parse', 'HEAD']))
    const status = yield* hostSync(() => run(root, ['status', '--porcelain']))
    const source = yield* hostSync(() => run(root, ['rev-parse', '--abbrev-ref', 'HEAD']))
    const provenance: CheckoutProvenance = {
      sha,
      dirty: status.length > 0,
      source: source.length > 0 ? source : 'unknown',
    }
    return provenance
  }).pipe(
    // A checkout that cannot be read has no provenance. The record says so,
    // and every consumer of it refuses the receipt rather than believing it.
    Effect.orElseSucceed((): CheckoutProvenance => ({
      sha: '',
      dirty: null,
      source: 'unavailable',
    }))
  )

/** Reads the provenance of a checkout; see {@link readCheckoutProvenanceEffect}. */
export function readCheckoutProvenance(
  root: string,
  run: ProvenanceRunner = defaultRunner
): CheckoutProvenance {
  return runHostSync(readCheckoutProvenanceEffect(root, run))
}

/**
 * Requires a provenance that can be reproduced.
 *
 * A dirty tree is refused: a receipt produced from uncommitted changes names
 * a commit that does not contain them, so it cannot be reproduced. A missing
 * commit or a missing source is refused for the same reason.
 */
export function assertReproducibleProvenance(provenance: unknown): ReproducibleProvenance {
  const record = isProvenanceRecord(provenance) ? provenance : {}
  const sha = record.sha
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('the receipt does not name the exact commit it was produced from')
  }
  if (record.dirty !== false) {
    throw new Error('the receipt was produced from a working tree that was not clean')
  }
  const source = record.source
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error('the receipt does not name the source it was produced from')
  }
  return { sha, dirty: false, source }
}
