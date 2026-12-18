// The CI gate for the fresh-account acceptance receipt.
//
// The acceptance lane prints a receipt and fails when it cannot prove
// anything. This is the CI side of that gate: a receipt is published only when
// it is the lane's own proof, it names the exact head the job checked out, and
// it shows a journey that really executed.
//
// A skipped run, a zero-pass run and a receipt from another tree are all
// refused. The lane's own contract is reused rather than restated: this module
// imports the acceptance lane's proof and provenance checks, so a receipt
// qualifies here exactly when it qualifies there.

import { Effect } from 'effect'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hostSync, runHostSync } from '../tooling/host-effect.ts'

import {
  classifyDisposableProofEvidence,
  type EvidenceClass,
} from '../database/fresh-postgres-acceptance/evidence.ts'
import {
  assertReproducibleProvenance,
  type ReproducibleProvenance,
} from '../database/fresh-postgres-acceptance/provenance.ts'
import {
  assertDatabaseProof,
  type UnverifiedReceipt,
} from '../database/fresh-postgres-acceptance/recovery.ts'

/** The measured counts a journey that really executed carries. */
const EXECUTED_COUNTS = ['accounts', 'mappedUsers', 'exchanges']

/** The refusals a journey that really executed carries. */
const REFUSED_CASES = ['origin', 'pkce', 'replay']

/** The receipt as the lane printed it, before any of its fields are trusted. */
export interface UnverifiedAcceptanceReceipt extends UnverifiedReceipt {
  readonly desktopPrincipal?: unknown
}

/** The journey result, once the checks above have established that it executed. */
export interface ProvenJourney {
  accounts: number
  mappedUsers: number
  exchanges: number
  /** The unowned accounts the journey left, which a proof requires to be none. */
  orphanUsers: number
}

/** What a receipt proved: the two heads it names, and the journey behind them. */
export interface ProvenAcceptance {
  checkout: ReproducibleProvenance
  module: ReproducibleProvenance
  journey: ProvenJourney
}

/** The run identity the published artifact records. */
export interface AcceptanceRunIdentity {
  head: string
  runId: string
  workflow: string
  repository: string
}

/** The artifact the job publishes: the receipt, plus the class and run it was gated as. */
export type AcceptanceArtifact = Record<string, unknown> & {
  evidence: EvidenceClass
  laneEvidence: unknown
  ciRun: AcceptanceRunIdentity
}

/** The fields the artifact records about the run that produced it. */
export interface AcceptanceArtifactOptions {
  environment?: Readonly<Record<string, string | undefined>>
  head?: string
  runId?: string
  workflow?: string
  repository?: string
}

/** A receipt as it arrives from a file or a log, before it is trusted. */
export type AcceptanceReceipt = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Requires the receipt to be a proof of the exact head, with real executed
 * tests behind it.
 *
 * `expectedSha` is the commit the job checked out. The receipt must name it:
 * a receipt that names any other commit, or a tree that was not clean, or a
 * tree the code did not come from, is refused.
 */
export function assertFreshAccountReceipt(
  receipt: UnverifiedAcceptanceReceipt,
  options: { expectedSha?: string } = {}
): ProvenAcceptance {
  const expectedSha = options.expectedSha
  if (typeof expectedSha !== 'string' || !/^[0-9a-f]{40}$/.test(expectedSha)) {
    throw new Error('the expected head is not an exact commit')
  }

  // The kind of proof this receipt has to be. The shared database-proof check
  // accepts every kind the repository knows, and the disposable proof's receipt
  // is a different proof of a different thing: the acceptance lane's own kind
  // is required here, so a receipt of another kind is refused.
  if (receipt.proofKind !== 'fresh-schema-acceptance') {
    throw new Error('the receipt is not a fresh-schema acceptance proof')
  }

  // The lane's own contract: a passed, real database proof. A simulated
  // result, a failed result and a result of another kind are refused there.
  assertDatabaseProof(receipt)

  // The exact head the job checked out, from a clean tree.
  const checkout = assertReproducibleProvenance(receipt.checkout)
  if (checkout.sha !== expectedSha) {
    throw new Error('the receipt does not name the exact head the job checked out')
  }
  const module = assertReproducibleProvenance(receipt.module)
  if (module.sha !== checkout.sha) {
    throw new Error('the receipt was produced from a different tree than the code came from')
  }

  // The journey really executed. A receipt without the journey's result, with
  // no measured account, exchange or mapping, or with no refused case, is a
  // result that proved nothing.
  const journey = receipt.desktopPrincipal
  if (!isRecord(journey)) {
    throw new Error('the receipt carries no journey result')
  }
  if (journey.provider !== 'better-auth') {
    throw new Error('the receipt did not run the real provider')
  }
  // Every identity the journey created is owned by an account. A mapped user
  // that no account owns is a broken mapping, and a receipt that carries one is
  // not a proof of a clean acceptance.
  const orphanUsers = journey.orphanUsers
  if (typeof orphanUsers !== 'number' || orphanUsers !== 0) {
    throw new Error('the receipt shows an orphan user')
  }
  const executed: Record<string, number> = {}
  for (const name of EXECUTED_COUNTS) {
    const measured = journey[name]
    if (typeof measured !== 'number' || !Number.isInteger(measured) || measured < 1) {
      throw new Error('the receipt shows no executed ' + name)
    }
    executed[name] = measured
  }
  const refused = journey.refused
  if (!isRecord(refused)) {
    throw new Error('the receipt shows no refused journey case')
  }
  for (const name of REFUSED_CASES) {
    const count = refused[name]
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error('the receipt shows no refused ' + name + ' case')
    }
  }

  // The checks above are what make the journey a proven one: the three measured
  // counts are taken from the receipt, not restated.
  return {
    checkout,
    module,
    journey: {
      accounts: executed.accounts,
      mappedUsers: executed.mappedUsers,
      exchanges: executed.exchanges,
      orphanUsers,
    },
  }
}

/**
 * The artifact the job publishes.
 *
 * The receipt keeps the class the lane gave it, and the artifact carries the
 * class the source may claim: a disposable proof that ran in CI is a CI
 * result. Both are present, so the relabel hides nothing.
 */
export function buildFreshAccountArtifact(
  receipt: UnverifiedAcceptanceReceipt,
  options: AcceptanceArtifactOptions = {}
): AcceptanceArtifact {
  const environment = options.environment ?? process.env
  return {
    ...receipt,
    evidence: classifyDisposableProofEvidence(environment),
    laneEvidence: receipt.evidence,
    ciRun: {
      head: options.head ?? '',
      runId: options.runId ?? '',
      workflow: options.workflow ?? '',
      repository: options.repository ?? '',
    },
  }
}

/**
 * The receipt the lane printed: the last line of its output that is JSON.
 * Anything else is not a receipt.
 */
export function parseAcceptanceReceipt(output: string | undefined): AcceptanceReceipt {
  const lines = String(output ?? '')
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
  // The array is a copy, so reversing it in place is the same result as
  // `toReversed`; the ES2022 library target has no `toReversed`.
  // oxlint-disable-next-line unicorn/no-array-reverse -- ES2022 library target
  for (const line of [...lines].reverse()) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed) && !Array.isArray(parsed)) return parsed
    } catch {
      // A line that is not JSON is not a receipt; an earlier one may be.
    }
  }
  throw new Error('the acceptance lane printed no receipt')
}

/** How the gate is invoked by a caller that already holds the lane's output. */
export interface GateAcceptanceOptions {
  /** The lane's own output; when absent, the receipt file is read instead. */
  output?: string
  receiptFile?: string
  expectedSha?: string
  artifactFile?: string
  environment?: Readonly<Record<string, string | undefined>>
  runId?: string
  workflow?: string
  repository?: string
}

/** What the gate proved, and the artifact it wrote. */
export interface GatedAcceptance {
  receipt: AcceptanceReceipt
  artifact: AcceptanceArtifact
  proven: ProvenAcceptance
}

/**
 * Gates the receipt the lane printed and writes the artifact the job
 * publishes. A refused receipt fails the job: the artifact is not written.
 */
export const gateAcceptanceReceiptEffect = (options: GateAcceptanceOptions = {}) =>
  Effect.gen(function* () {
    const output =
      options.output ??
      (yield* hostSync(() => readFileSync(resolve(options.receiptFile as string), 'utf8')))
    const gated = yield* hostSync((): GatedAcceptance => {
      const receipt = parseAcceptanceReceipt(output)
      const proven = assertFreshAccountReceipt(receipt, { expectedSha: options.expectedSha })
      const artifact = buildFreshAccountArtifact(receipt, {
        environment: options.environment,
        head: options.expectedSha,
        runId: options.runId,
        workflow: options.workflow,
        repository: options.repository,
      })
      return { receipt, artifact, proven }
    })
    const artifactFile = options.artifactFile
    if (artifactFile) {
      yield* hostSync(() =>
        writeFileSync(resolve(artifactFile), `${JSON.stringify(gated.artifact, null, 2)}\n`)
      )
    }
    return gated
  })

/**
 * Gates the receipt the lane printed and writes the artifact the job
 * publishes. A refused receipt fails the job: the artifact is not written.
 */
export function gateAcceptanceReceipt(options: GateAcceptanceOptions = {}): GatedAcceptance {
  return runHostSync(gateAcceptanceReceiptEffect(options))
}

/** The seams the program reports through, so a test can run it without a console. */
export interface AcceptanceMainOptions {
  environment?: Readonly<Record<string, string | undefined>>
  log?: (message: string) => void
  fail?: (message: string) => void
}

/**
 * The gate as the job runs it: the exit code the job sees.
 *
 * The program never throws out of here. A refused receipt is a failed job, a
 * missing argument is a usage error, and a proof of the exact head is a pass.
 */
export const mainEffect = (argv: readonly string[], options: AcceptanceMainOptions = {}) =>
  Effect.gen(function* () {
    const environment = options.environment ?? process.env
    const log = options.log ?? console.log
    const fail = options.fail ?? console.error
    const [receiptFile, expectedSha, artifactFile] = argv
    if (!receiptFile || !expectedSha || !artifactFile) {
      fail(
        'usage: ci-fresh-account-acceptance.ts <receipt-file> <expected-head-sha> <artifact-file>'
      )
      return 2
    }
    return yield* gateAcceptanceReceiptEffect({
      receiptFile,
      expectedSha,
      artifactFile,
      environment,
      runId: environment.GITHUB_RUN_ID ?? environment.CI_PIPELINE_ID,
      workflow: environment.GITHUB_WORKFLOW ?? environment.CI_JOB_NAME,
      repository: environment.GITHUB_REPOSITORY ?? environment.CI_PROJECT_PATH,
    }).pipe(
      Effect.map(({ artifact, proven }) => {
        log(
          'the fresh-account acceptance receipt was gated: ' +
            JSON.stringify({
              head: proven.checkout.sha,
              evidence: artifact.evidence,
              laneEvidence: artifact.laneEvidence,
              accounts: proven.journey.accounts,
              exchanges: proven.journey.exchanges,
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

export function main(argv: readonly string[], options: AcceptanceMainOptions = {}): number {
  return runHostSync(mainEffect(argv, options))
}

// The job runs this module with Node, whose `import.meta.main` is absent
// before Node 24, so the fallback names the entry point as well.
const mainFlag: boolean | undefined = import.meta.main
if (mainFlag ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
