/// <reference lib="es2023.array" />
// The CI gate for the built-Worker desktop-auth receipt.
//
// The qualification is the acceptance lane's own: it prints one receipt, and
// the exit status is the verdict. This gate is the CI side of that contract. A
// receipt is published only when it proves the exact head the job checked out,
// when every assertion it made passed, and when the teardown removed what the
// run owned.
//
// The contract is the receipt the qualification publishes. This gate reads it
// and applies the rules that contract states: the proof kind, the pass rule
// (every assertion passed, and the run proved something), the evidence class,
// the exact source and head with the artifact's identity and its digest, and
// the cleanup verdict that the receipt may only carry once the Worker was
// stopped and its material was removed. The shared provenance check is
// imported rather than restated.
//
// A receipt is counted, not believed: the assertions it carries have to be
// there, have to have the shape the contract declares, and the counts that
// summarize them have to be the numbers those assertions say. A receipt that
// carries no assertion cannot claim that it passed some.
//
// The gate runs with Node, on the runtime the repository pins, like the
// fresh-account gate beside it. The qualification's own TypeScript modules are
// not imported here: they use extensionless internal imports that Node's
// resolver cannot load, and importing them would pull files this lane does not
// own into the coverage gate. The contract's rules are pinned against its
// source instead, so the two cannot drift apart unnoticed.

import { Effect } from 'effect'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertReproducibleProvenance } from '../../database/fresh-postgres-acceptance/provenance.ts'
import { hostSync, runHostSync } from '../../tooling/host-effect.ts'

type BuiltWorkerAssertion = {
  name: string
  passed: boolean
  detail: string
  attempts: number
  outcomes: string[]
}

type BuiltWorkerReceipt = Record<string, unknown>
type BuiltWorkerReceiptOptions = { expectedSha?: unknown }

type ArtifactEvidence = {
  digest?: unknown
  sha?: unknown
  dirty?: unknown
  verified?: unknown
}

type CleanupEvidence = {
  workerStopped?: unknown
  materialRemoved?: unknown
}

type BuiltWorkerProof = {
  checkout: ReturnType<typeof assertReproducibleProvenance>
  module: ReturnType<typeof assertReproducibleProvenance>
  artifact: ArtifactEvidence & { digest: string; sha: string; dirty: false; verified: true }
  cleanup: CleanupEvidence & { workerStopped: true; materialRemoved: true }
}

type GateBuiltWorkerOptions = {
  expectedSha?: unknown
  artifactFile?: string
} & ({ output: unknown } | { receiptFile: string })

type BuiltWorkerGateRunOptions = {
  log?: (message: string) => void
  fail?: (message: string) => void
}

/** The prefix the qualification prints its receipt with. */
export const BUILT_WORKER_RECEIPT_PREFIX = 'BUILT_WORKER_DESKTOP_AUTH '

/** The kind of proof the qualification publishes. */
export const BUILT_WORKER_PROOF_KIND = 'built-worker-desktop-auth'
// Minimum lifecycle evidence required by this gate. Additional assertions may be present.
export const REQUIRED_AUTH_ASSERTIONS = Object.freeze([
  'the-built-worker-signs-up-a-fresh-account',
  'the-provider-reads-the-signup-session',
  'the-provider-sign-out-clears-the-session',
  'the-provider-refuses-the-signed-out-cookie',
  'the-desktop-authorize-route-refuses-the-signed-out-cookie',
  'the-provider-refuses-a-wrong-password',
  'the-provider-password-login-issues-a-session',
  'the-provider-password-login-resolves-the-same-user-with-a-new-session',
  'the-provider-keeps-the-old-cookie-revoked-after-password-login',
  'the-desktop-authorize-route-refuses-a-request-without-a-session',
  'the-desktop-authorize-route-refuses-an-undefined-parameter',
  'the-desktop-authorize-route-issues-an-authorization-code',
  'the-desktop-exchange-route-issues-a-session',
  'the-desktop-exchange-route-refuses-a-wrong-pkce-verifier',
  'the-desktop-exchange-route-refuses-an-untrusted-origin',
  'the-desktop-exchange-route-refuses-a-replayed-code',
  'the-desktop-exchange-preflight-refuses-an-untrusted-origin',
  'the-desktop-refresh-route-refuses-a-missing-origin',
  'the-desktop-refresh-route-refuses-a-untrusted-origin',
  'the-desktop-logout-route-refuses-a-missing-origin',
  'the-desktop-logout-route-refuses-a-untrusted-origin',
  'the-desktop-revoke-route-refuses-a-missing-origin',
  'the-desktop-revoke-route-refuses-a-untrusted-origin',
  'the-desktop-refresh-route-rotates-a-session',
  'the-desktop-refresh-route-refuses-the-previous-credential',
  'the-desktop-logout-route-revokes-a-session',
  'the-desktop-refresh-route-refuses-a-logged-out-session',
  'the-desktop-exchange-route-issues-a-distinct-session-for-revocation',
  'the-desktop-revoke-route-revokes-a-session',
  'the-desktop-refresh-route-refuses-a-revoked-session',
  'no-response-is-cacheable',
  'no-response-carries-a-secret',
])

/** The shape of a sha256 digest, the way the repository writes it everywhere. */
const SHA256_DIGEST = /^[0-9a-f]{64}$/

/**
 * True when a count is a finite, non-negative integer.
 *
 * A fraction, a string, `NaN`, an infinity and a negative number cannot count
 * anything, and a receipt that carries one cannot be counted either.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Requires one assertion to have the shape the contract declares.
 *
 * A malformed assertion is not an assertion. A receipt that carries one
 * cannot be counted, and the counts that summarize it cannot be trusted
 * either, so the receipt is refused before any count is read.
 */
function assertAssertionShape(assertion: unknown): BuiltWorkerAssertion {
  if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) {
    throw new Error('the receipt carries a malformed assertion')
  }
  const record = assertion as Record<string, unknown>
  if (typeof record.name !== 'string' || record.name.length === 0) {
    throw new Error('the receipt carries an assertion without a name')
  }
  if (typeof record.passed !== 'boolean') {
    throw new Error('the receipt carries an assertion without a result')
  }
  if (typeof record.detail !== 'string') {
    throw new Error('the receipt carries an assertion without a detail')
  }
  // An assertion that made no attempt made no attempt at all, and cannot be
  // a result.
  if (!isCount(record.attempts) || record.attempts < 1) {
    throw new Error('the receipt carries an assertion without a usable attempt count')
  }
  if (!Array.isArray(record.outcomes) || record.outcomes.length === 0) {
    throw new Error('the receipt carries an assertion without an outcome')
  }
  for (const outcome of record.outcomes) {
    if (typeof outcome !== 'string' || outcome.length === 0) {
      throw new Error('the receipt carries an assertion with a malformed outcome')
    }
  }
  return record as unknown as BuiltWorkerAssertion
}

/**
 * The receipt the qualification printed, or a failure when it printed none.
 *
 * A run that failed, was cancelled or was interrupted prints no receipt at
 * all, and a receipt that is not the qualification's own is not a receipt.
 */
export function parseBuiltWorkerReceipt(output: unknown): BuiltWorkerReceipt {
  for (const line of String(output ?? '')
    .split('\n')
    .toReversed()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith(BUILT_WORKER_RECEIPT_PREFIX)) continue
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(BUILT_WORKER_RECEIPT_PREFIX.length))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as BuiltWorkerReceipt
    } catch {
      // A line that is not JSON is not a receipt; an earlier one may be.
    }
  }
  throw new Error('the built-Worker qualification printed no receipt')
}

/**
 * Requires the receipt to be a proof of the exact head, with real assertions
 * behind it and its own cleanup settled.
 *
 * `expectedSha` is the commit the job checked out. The receipt has to name it:
 * a receipt that names another commit is not a proof of this pull request, and
 * a Worker that was built from another tree is not a proof of it either.
 */
export function assertBuiltWorkerReceipt(
  receipt: BuiltWorkerReceipt,
  options: BuiltWorkerReceiptOptions = {}
): BuiltWorkerProof {
  const expectedSha = options.expectedSha
  if (typeof expectedSha !== 'string' || !/^[0-9a-f]{40}$/.test(expectedSha)) {
    throw new Error('the expected head is not an exact commit')
  }

  // The kind of proof this receipt has to be. The shared database-proof check
  // accepts every kind the repository knows, and this is the qualification's
  // own kind: a receipt of another kind is not a proof of the built Worker.
  if (receipt?.proofKind !== BUILT_WORKER_PROOF_KIND) {
    throw new Error('the receipt is not a built-Worker desktop-auth proof')
  }

  // A failed receipt carries no value, and a simulated result proves nothing.
  if (receipt?.status !== 'passed') {
    throw new Error('the receipt is not a passed proof')
  }
  if (receipt?.evidence === 'simulated') {
    throw new Error('a simulated result does not prove a built Worker')
  }
  // A receipt that does not say how much it is worth is not evidence. Only the
  // classes a real run may claim are accepted: a CI run and a local disposable
  // run both prove a built Worker, and nothing else does.
  if (receipt?.evidence !== 'ci' && receipt?.evidence !== 'local-disposable') {
    throw new Error('the receipt does not carry a real evidence class')
  }

  // The assertions the receipt carries. A receipt that carries no assertion
  // list, an empty one, or a malformed one proves nothing: the counts that
  // summarize it cannot be trusted either, so the receipt is refused before
  // any count is read.
  const assertions = receipt?.assertions
  if (!Array.isArray(assertions)) {
    throw new Error('the receipt carries no assertion list')
  }
  if (assertions.length === 0) {
    throw new Error('the receipt carries no assertion')
  }
  const received = assertions.map((assertion: unknown) => assertAssertionShape(assertion))

  // The counts have to be the numbers the assertions themselves say. A
  // receipt that claims more passes than it carries, or a failed count that
  // no assertion accounts for, is not a receipt: a receipt that carries no
  // assertion at all must not be able to claim that it passed some.
  if (!isCount(receipt.passed) || !isCount(receipt.failed)) {
    throw new Error('the receipt does not carry integer assertion counters')
  }
  const failedAssertions = received.filter((assertion) => assertion.passed !== true)
  const passedAssertions = received.length - failedAssertions.length
  if (receipt.passed !== passedAssertions || receipt.failed !== failedAssertions.length) {
    throw new Error('the receipt counters do not match the assertions it carries')
  }

  // The pass rule the contract states: every assertion passed, and the run
  // proved something. A run that proved nothing is a failed run.
  if (failedAssertions.length > 0) {
    throw new Error('the built-Worker qualification failed')
  }

  const names = received.map((assertion) => assertion.name)
  if (new Set(names).size !== names.length) {
    throw new Error('the receipt carries duplicate assertion names')
  }
  for (const name of REQUIRED_AUTH_ASSERTIONS) {
    if (!names.includes(name)) throw new Error('the receipt is missing required assertion: ' + name)
  }

  // The exact head, from a clean tree, and the code from the same tree.
  const checkout = assertReproducibleProvenance(receipt.checkout)
  if (checkout.sha !== expectedSha) {
    throw new Error('the receipt does not name the exact head the job checked out')
  }
  const module = assertReproducibleProvenance(receipt.module)
  if (module.sha !== checkout.sha) {
    throw new Error('the receipt was produced from a different tree than the code came from')
  }

  // The artifact the qualification proved belongs to this checkout: the build
  // stamp names this exact commit, the tree it was built from was clean, and
  // the artifact carries the digest of the build it was.
  const worker = receipt.worker as { built?: unknown; artifact?: ArtifactEvidence } | undefined
  if (worker?.built !== true) {
    throw new Error('the receipt does not name a built Worker')
  }
  const artifact = worker.artifact
  if (artifact?.verified !== true) {
    throw new Error('the built Worker was not proved to belong to this checkout')
  }
  if (typeof artifact.digest !== 'string' || !SHA256_DIGEST.test(artifact.digest)) {
    throw new Error('the built Worker carries no usable artifact digest')
  }
  if (artifact.sha !== checkout.sha) {
    throw new Error('the built Worker was built from another commit')
  }
  if (artifact.dirty !== false) {
    throw new Error('the built Worker was built from a tree that was not clean')
  }

  // The cleanup gate: the receipt may only exist when the Worker was stopped
  // and its material was removed. A container the run could not remove is
  // reported by the job's own resource check.
  const cleanup = receipt.cleanup as CleanupEvidence | undefined
  if (!cleanup) {
    throw new Error('the receipt carries no cleanup verdict')
  }
  if (cleanup.workerStopped !== true || cleanup.materialRemoved !== true) {
    throw new Error('the run did not clean up after itself')
  }

  return {
    checkout,
    module,
    artifact: artifact as BuiltWorkerProof['artifact'],
    cleanup: cleanup as BuiltWorkerProof['cleanup'],
  }
}

/**
 * Gates the receipt the qualification printed and writes the artifact the job
 * publishes. A refused receipt fails the job: the artifact is not written.
 */
export const gateBuiltWorkerReceiptEffect = (options: GateBuiltWorkerOptions) =>
  Effect.gen(function* () {
    const output =
      'output' in options
        ? options.output
        : yield* hostSync(() => readFileSync(resolve(options.receiptFile), 'utf8'))
    const gated = yield* hostSync(() => {
      const receipt = parseBuiltWorkerReceipt(output)
      const proven = assertBuiltWorkerReceipt(receipt, { expectedSha: options.expectedSha })
      return { receipt, proven }
    })
    const artifactFile = options.artifactFile
    if (artifactFile) {
      yield* hostSync(() =>
        writeFileSync(resolve(artifactFile), `${JSON.stringify(gated.receipt, null, 2)}\n`)
      )
    }
    return gated
  })

/**
 * Gates the receipt the qualification printed and writes the artifact the job
 * publishes. A refused receipt fails the job: the artifact is not written.
 */
export function gateBuiltWorkerReceipt(options: GateBuiltWorkerOptions): {
  receipt: BuiltWorkerReceipt
  proven: BuiltWorkerProof
} {
  return runHostSync(gateBuiltWorkerReceiptEffect(options))
}

/**
 * The gate as the job runs it: the exit code the job sees.
 *
 * The program never throws out of here. A refused receipt is a failed job, a
 * missing argument is a usage error, and a proof of the exact head is a pass.
 */
export const mainEffect = (argv: readonly string[], options: BuiltWorkerGateRunOptions = {}) =>
  Effect.gen(function* () {
    const log = options.log ?? console.log
    const fail = options.fail ?? console.error
    const [receiptFile, expectedSha, artifactFile] = argv
    if (!receiptFile || !expectedSha || !artifactFile) {
      fail(
        'usage: ci-built-worker-desktop-auth.ts <receipt-file> <expected-head-sha> <artifact-file>'
      )
      return 2
    }
    return yield* gateBuiltWorkerReceiptEffect({
      receiptFile,
      expectedSha,
      artifactFile,
    }).pipe(
      Effect.map(({ receipt, proven }) => {
        log(
          'the built-Worker desktop-auth receipt was gated: ' +
            JSON.stringify({
              head: proven.checkout.sha,
              evidence: receipt.evidence,
              artifact: proven.artifact.digest,
              assertions: receipt.passed,
            })
        )
        return 0
      }),
      Effect.catch(({ original }) =>
        Effect.sync(() => {
          fail(original instanceof Error ? original.message : String(original))
          return 1
        })
      )
    )
  })

/**
 * The gate as the job runs it: the exit code the job sees.
 *
 * The program never throws out of here. A refused receipt is a failed job, a
 * missing argument is a usage error, and a proof of the exact head is a pass.
 */
export function main(argv: readonly string[], options: BuiltWorkerGateRunOptions = {}): number {
  return runHostSync(mainEffect(argv, options))
}

// The job runs this module with Node, whose `import.meta.main` is absent
// before Node 24, so the fallback names the entry point as well.
const mainFlag: boolean | undefined = import.meta.main
if (mainFlag ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
