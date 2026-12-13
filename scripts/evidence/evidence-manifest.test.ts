import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  ACCEPTANCE_IDS,
  CommandError,
  countDispositions,
  DISPOSITION,
  LIVE_RUN_STEPS,
  gitCheckout,
  MAX_EVIDENCE_BYTES,
  openAuthorizedCheckout,
  parseJunit,
  REQUIRED_IDS,
  REQUIREMENT_IDS,
  repositoryIo,
  runCommand,
  STATUS,
  validateEvidenceManifest,
} from './evidence-manifest.ts'
import type {
  BlobAtSha,
  EvidenceEntry,
  GitCheckout,
  JunitReceipt,
  ManifestDocument,
  RepositoryDeclaration,
  RepositoryIo,
  ValidationReport,
  ValidationResult,
  WorkingFile,
} from './evidence-manifest.ts'

const root = resolve(import.meta.dir, '../..')
const SHA = '1'.repeat(40)
const ROOT = '9'.repeat(40)
const OTHER_SHA = '2'.repeat(40)
const CONTRACT = 'pi-durable-2026-10'
const EXECUTION_SCHEMA = 'adea.evidence.execution.v1'
const CANDIDATE_SCHEMA = 'adea.evidence.candidate.v1'
const TEST_PATH = 'scripts/evidence/evidence-manifest.test.ts'
const TEST_TITLE = 'validates every mapped id'
const testRef = { kind: 'test-reference', repository: 'adea', path: TEST_PATH, name: TEST_TITLE }
const criterionA01 = {
  text: 'the designated lead is the only lead',
  tests: [{ repository: 'adea', path: TEST_PATH, name: TEST_TITLE }],
}

/** One committed blob as a fixture writes it. */
type FakeBlob = { content?: string; regular?: boolean; size?: number }
/** One working-tree file as a fixture writes it; an envelope is written as the bytes it is. */
type FakeWorkingFile = {
  content?: string | Buffer
  regular?: boolean
  size?: number
  outside?: boolean
}

const sha256Of = (bytes: Buffer | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** A local checkout fake: committed blobs keyed by `<sha>:<path>`. */
function checkoutFake({
  commits = [SHA],
  roots = { [SHA]: [ROOT] },
  blobs = {},
}: {
  commits?: string[]
  roots?: Record<string, string[]>
  blobs?: Record<string, FakeBlob>
} = {}): GitCheckout {
  return {
    commitExists: (sha: string) => commits.includes(sha),
    rootCommits: (sha: string) => roots[sha] ?? [],
    blobAtSha: (sha: string, path: string) => {
      const blob = blobs[`${sha}:${path}`]
      if (blob === undefined) return null
      const bytes = Buffer.from(blob.content ?? '')
      return {
        regular: blob.regular ?? true,
        mode: blob.regular === false ? '120000' : '100644',
        size: blob.size ?? bytes.length,
        bytes: () => bytes,
      }
    },
  }
}

const testBlobs = () => ({
  [`${SHA}:${TEST_PATH}`]: { content: `test('${TEST_TITLE}', () => {})` },
})

/** I/O fake: `checkouts` by repository key, `working` files by repo-relative path. */
function fixtureIo({
  checkouts = { adea: checkoutFake({ blobs: testBlobs() }) },
  working = {},
}: { checkouts?: Record<string, GitCheckout>; working?: Record<string, FakeWorkingFile> } = {}) {
  const file = (path: string): WorkingFile | null => {
    const entry = working[path]
    if (entry === undefined) return null
    if (entry.outside) return { outside: true }
    const bytes = Buffer.from(entry.content ?? '')
    return { regular: entry.regular ?? true, size: entry.size ?? bytes.length, bytes: () => bytes }
  }
  return {
    checkout: (repository: string) => checkouts[repository] ?? null,
    workingFile: file,
    // A fake holds no authorized sessions, so it has no provenance to report and nothing to close.
    sources: () => ({}),
    close: () => {},
  }
}

/** The checkout mapped to a repository key; every fixture here maps the key it reads. */
function checkoutOf(io: RepositoryIo, repository = 'adea'): GitCheckout {
  const checkout = io.checkout(repository)
  if (checkout === null) throw new Error(`no checkout mapped for ${repository}`)
  return checkout
}

/** The committed blob at one revision; the fixture always commits the paths the test reads. */
function blobOf(checkout: GitCheckout, sha: string, path: string): BlobAtSha {
  const blob = checkout.blobAtSha(sha, path)
  if (blob === null) throw new Error(`no blob for ${path} at ${sha}`)
  return blob
}

/** A working file the fixture wrote as readable evidence. */
function workingFileOf(io: RepositoryIo, path: string) {
  const file = io.workingFile(path)
  if (file === null || file.outside === true) throw new Error(`no working file for ${path}`)
  return file
}

/** The receipt of a document the test wrote as valid JUnit. */
function receiptOf(xml: string): JunitReceipt {
  const receipt = parseJunit(xml)
  if (receipt === null) throw new Error('expected the document to parse as JUnit')
  return receipt
}

function junit(titles: string[], failing: string[] = []) {
  const cases = titles
    .map((title) =>
      failing.includes(title)
        ? `    <testcase name="${title}" classname="" time="0.1"><failure message="boom"/></testcase>`
        : `    <testcase name="${title}" classname="" time="0.1" />`
    )
    .join('\n')
  const summary = `tests="${titles.length}" failures="${failing.length}" errors="0" skipped="0"`
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" ${summary}>\n  <testsuite name="x" ${summary}>\n${cases}\n  </testsuite>\n</testsuites>\n`
}

/** One execution envelope as a test writes it, including the fields a rejection case tampers with. */
type RunOptions = {
  titles?: string[]
  failing?: string[]
  file?: string
  ids?: string[]
  repository?: string
  executedAtHead?: string
  envelope?: Record<string, unknown>
}

/** One execution envelope: the run's record and its JUnit document, bound to a repository and revision. */
function runFor(
  prefix: string,
  {
    titles = [TEST_TITLE],
    failing = [],
    file = TEST_PATH,
    ids = ['A01'],
    repository = 'adea',
    executedAtHead = SHA,
    envelope: overrides = {},
  }: RunOptions = {}
) {
  const envelope = Buffer.from(
    JSON.stringify({
      schema: EXECUTION_SCHEMA,
      repository,
      sourceSha: SHA,
      executedAtHead,
      file,
      command: `bun test ${file}`,
      exitCode: 0,
      status: 'passed',
      summary: { pass: titles.length - failing.length, fail: failing.length },
      ids,
      junit: junit(titles, failing),
      ...overrides,
    })
  )
  return {
    files: { [`${prefix}.json`]: { content: envelope } },
    ref: {
      kind: 'execution-reference',
      repository,
      path: `${prefix}.json`,
      sha256: sha256Of(envelope),
    },
  }
}

/** One candidate envelope as a test writes it, including the fields a rejection case tampers with. */
type CandidateOptions = {
  id?: string
  sources?: Record<string, string>
  contractVersion?: string
  channel?: string
  repository?: string
  file?: string
  titles?: string[]
  failing?: string[]
  envelope?: Record<string, unknown>
}

/** One candidate envelope: the candidate build's run of one repository's test file, pinned by sources. */
function candidateFor(
  prefix: string,
  {
    id = 'A01',
    sources = { adea: SHA },
    contractVersion = CONTRACT,
    channel = 'packaged',
    repository = 'adea',
    file = TEST_PATH,
    titles = [TEST_TITLE],
    failing = [],
    envelope: overrides = {},
  }: CandidateOptions = {}
) {
  const envelope = Buffer.from(
    JSON.stringify({
      schema: CANDIDATE_SCHEMA,
      candidateId: prefix,
      channel,
      contractVersion,
      repository,
      file,
      sources,
      ids: [id],
      exitCode: 0,
      status: 'passed',
      summary: { pass: titles.length - failing.length, fail: failing.length },
      junit: junit(titles, failing),
      ...overrides,
    })
  )
  return {
    files: { [`${prefix}.json`]: { content: envelope } },
    ref: { kind: 'candidate-reference', path: `${prefix}.json`, sha256: sha256Of(envelope) },
  }
}

const ADEA = { name: 'adea-ai/adea', rootCommit: ROOT, sourceSha: SHA }

// Entries are deliberately loose: the rejection cases hand the validator entries that must fail, and
// the validator's own schema errors are what is under test, not this helper's types.
function manifest(entries: unknown[] = [], overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    issue: 1225,
    parent: 1183,
    repositories: { adea: ADEA },
    compatibility: { contractVersions: [CONTRACT] },
    entries,
    ...overrides,
  }
}

/** A complete A01: one runner-verified test and one passing run, with working files. */
function completeA01({ overrides = {}, run = runFor('artifacts/a01-run'), extra = {} } = {}) {
  return {
    io: fixtureIo({ working: { ...run.files, ...extra } }),
    entry: {
      id: 'A01',
      coverage: 'complete',
      criteria: [criterionA01],
      repoEvidence: [testRef, run.ref],
      candidateEvidence: [],
      ...overrides,
    },
  }
}

/**
 * `ValidationReport.results` is declared `unknown[]`; the validator fills it with one result per id
 * (`ValidationResult`), so the per-id assertions read it as that.
 */
const resultsOf = (report: ValidationReport): ValidationResult[] =>
  report.results as ValidationResult[]

const statusOf = (report: ValidationReport, id: string): ValidationResult => {
  const result = resultsOf(report).find((candidate) => candidate.id === id)
  if (result === undefined) throw new Error(`no result for ${id}`)
  return result
}
const withRemote = (remote: unknown) =>
  validateEvidenceManifest(
    manifest([], { repositories: { adea: { ...ADEA, remote } } }),
    fixtureIo()
  ).schemaErrors

describe('evidence manifest id universe', () => {
  test('covers the 24 requirements and A01–A40 named by #1225', () => {
    expect(REQUIREMENT_IDS).toHaveLength(24)
    expect(ACCEPTANCE_IDS).toHaveLength(40)
    expect(REQUIRED_IDS).toHaveLength(64)
  })
})

describe('schema and repository identity', () => {
  test('rejects unknown, duplicate, and malformed entries', () => {
    const io = fixtureIo()
    const { entry } = completeA01()
    expect(validateEvidenceManifest(manifest([{ ...entry, id: 'A41' }]), io).schemaErrors).toEqual([
      'unknown id A41',
    ])
    expect(validateEvidenceManifest(manifest([entry, entry]), io).schemaErrors).toEqual([
      'duplicate entry A01',
    ])
    expect(validateEvidenceManifest(manifest([{ id: 'A01' }]), io).schemaErrors[0]).toContain(
      'must list repoEvidence'
    )
  })

  test('coverage must be explicit; partial lists gaps; complete lists criteria and no gaps', () => {
    const io = fixtureIo()
    const { entry } = completeA01()
    const { coverage: _omitted, ...bare } = entry
    expect(validateEvidenceManifest(manifest([bare]), io).schemaErrors).toEqual([
      'A01 coverage must be complete or partial',
    ])
    expect(
      validateEvidenceManifest(manifest([{ ...entry, coverage: 'partial', gaps: [] }]), io)
        .schemaErrors
    ).toEqual(['A01 partial coverage must list gaps'])
    expect(
      validateEvidenceManifest(manifest([{ ...entry, criteria: undefined }]), io).schemaErrors
    ).toEqual(['A01 complete coverage must list criteria'])
    expect(
      validateEvidenceManifest(manifest([{ ...entry, gaps: ['x'] }]), io).schemaErrors
    ).toEqual(['A01 complete coverage must not list gaps'])
    expect(
      validateEvidenceManifest(manifest([{ ...entry, criteria: [{ text: 'x', tests: [] }] }]), io)
        .schemaErrors
    ).toEqual(['A01 criterion must name text and at least one test {repository, path, name}'])
  })

  test('references must name a declared repository; source references are validated the same way', () => {
    const io = fixtureIo()
    const { entry } = completeA01()
    expect(
      validateEvidenceManifest(
        manifest([{ ...entry, repoEvidence: [{ ...testRef, repository: 'ghost' }] }]),
        io
      ).schemaErrors
    ).toEqual(['A01 references unknown repository ghost'])
    // A declared-looking source reference to an undeclared repository must fail closed, not throw.
    const partial = {
      id: 'A02',
      coverage: 'partial',
      gaps: ['x'],
      repoEvidence: [],
      candidateEvidence: [],
      sourceReferences: [{ repository: 'ghost', path: TEST_PATH }],
    }
    expect(validateEvidenceManifest(manifest([partial]), io).schemaErrors).toEqual([
      'A02 source reference must name a declared repository and path',
    ])
  })

  test('the home repository must include a root that the checkout actually contains', () => {
    const wrongRoot = fixtureIo({
      checkouts: { adea: checkoutFake({ roots: { [SHA]: [OTHER_SHA] } }) },
    })
    expect(validateEvidenceManifest(manifest([]), wrongRoot).schemaErrors).toEqual([
      `local checkout for adea is not adea-ai/adea (root ${ROOT} absent)`,
    ])
    const missing = fixtureIo({ checkouts: { adea: checkoutFake({ commits: [] }) } })
    expect(validateEvidenceManifest(manifest([]), missing).schemaErrors).toEqual([
      `adea sourceSha ${SHA} is not a commit in its local checkout`,
    ])
    expect(
      validateEvidenceManifest(
        manifest([], { repositories: { adea: { ...ADEA, sourceSha: 'abc' } } }),
        fixtureIo()
      ).ok
    ).toBe(false)
  })

  test('a declared remote must be an HTTPS .git URL on gitlab.com or github.com', () => {
    expect(withRemote('https://gitlab.com/adea-ai/ade/control-plane.git')).toEqual([])
    expect(withRemote('https://github.com/adea-ai/adea.git')).toEqual([])
    for (const remote of [
      'http://gitlab.com/adea-ai/ade/control-plane.git',
      'https://example.com/adea-ai/adea.git',
      'https://gitlab.com.example.com/adea-ai/adea.git',
      'https://gitlab.com/adea-ai/adea',
      'file:///tmp/adea.git',
      'git@gitlab.com:adea-ai/adea.git',
      7,
    ]) {
      expect(withRemote(remote)).toEqual([
        'adea.remote must be an https://gitlab.com/… or https://github.com/… .git URL',
      ])
    }
  })
})

/** A partial A01 that carries only a disposition. */
const partialA01 = (disposition: unknown) => ({
  id: 'A01',
  coverage: 'partial',
  gaps: ['x'],
  disposition,
  repoEvidence: [],
  candidateEvidence: [],
})

const errorsFor = (disposition: unknown) =>
  validateEvidenceManifest(manifest([partialA01(disposition)]), fixtureIo()).schemaErrors

describe('dispositions', () => {
  const link = {
    repository: 'adea-ai/control-plane',
    number: 1478,
    url: 'https://github.com/adea-ai/control-plane/pull/1478',
    title: 'retire the LangGraph runtime',
  }

  test('a valid disposition is counted and never changes the status', () => {
    const report = validateEvidenceManifest(
      manifest([
        partialA01({ state: DISPOSITION.needsLiveRun, liveRun: ['lead-turn'], note: 'n' }),
      ]),
      fixtureIo()
    )
    expect(report.schemaErrors).toEqual([])
    expect(statusOf(report, 'A01')).toMatchObject({
      status: STATUS.pending,
      disposition: { state: DISPOSITION.needsLiveRun },
    })
    expect(report.dispositions).toMatchObject({ 'needs-live-run': 1, unassigned: 63 })
    expect(LIVE_RUN_STEPS).toEqual([
      'lead-turn',
      'child-session',
      'child-cancel',
      'cap-and-alert',
      'relay-approval',
    ])
  })

  test('the state is one of four and carries a note', () => {
    expect(errorsFor({ state: 'passed', note: 'n' })[0]).toContain('disposition.state must be')
    expect(errorsFor('repo-evidence')[0]).toContain('disposition.state must be')
    expect(errorsFor({ state: DISPOSITION.repoEvidence })).toEqual([
      'A01 disposition must carry a note',
    ])
  })

  test('a live run names distinct known steps, and only a live run names steps', () => {
    for (const liveRun of [undefined, [], ['soak'], ['lead-turn', 'lead-turn']]) {
      expect(errorsFor({ state: DISPOSITION.needsLiveRun, liveRun, note: 'n' })[0]).toContain(
        'needs-live-run must list distinct steps'
      )
    }
    expect(
      errorsFor({ state: DISPOSITION.needsPackagedCandidate, liveRun: ['lead-turn'], note: 'n' })
    ).toEqual(['A01 only needs-live-run may list liveRun'])
  })

  test('superseded links what replaced it and cannot claim complete coverage', () => {
    expect(errorsFor({ state: DISPOSITION.superseded, supersededBy: [link], note: 'n' })).toEqual(
      []
    )
    for (const supersededBy of [
      undefined,
      [],
      [{ ...link, number: 1479 }],
      [{ ...link, repository: 'adea-ai/adea' }],
      [{ ...link, url: 'http://github.com/adea-ai/control-plane/pull/1478' }],
      [{ ...link, title: '' }],
    ]) {
      expect(errorsFor({ state: DISPOSITION.superseded, supersededBy, note: 'n' })[0]).toContain(
        'superseded must link'
      )
    }
    expect(errorsFor({ state: DISPOSITION.repoEvidence, supersededBy: [link], note: 'n' })).toEqual(
      ['A01 only superseded may list supersededBy']
    )
    const { entry } = completeA01({
      overrides: {
        disposition: { state: DISPOSITION.superseded, supersededBy: [link], note: 'n' },
      },
    })
    expect(validateEvidenceManifest(manifest([entry]), fixtureIo()).schemaErrors).toEqual([
      'A01 superseded cannot claim complete coverage',
    ])
  })

  test('ids without a disposition are counted as unassigned', () => {
    expect(countDispositions([])).toEqual({
      'repo-evidence': 0,
      'needs-live-run': 0,
      'needs-packaged-candidate': 0,
      superseded: 0,
      unassigned: REQUIRED_IDS.length,
    })
  })
})

describe('repository evidence: declarations, executions, and receipts', () => {
  test('a declaration alone is pending when partial and invalid when complete', () => {
    const io = fixtureIo()
    const partial = {
      id: 'A01',
      coverage: 'partial',
      gaps: ['no run'],
      repoEvidence: [testRef],
      candidateEvidence: [],
    }
    const report = validateEvidenceManifest(manifest([partial]), io)
    expect(statusOf(report, 'A01')).toMatchObject({
      status: STATUS.pending,
      reasons: ['declaration only, no execution-reference', 'gap: no run'],
    })
    expect(report.ok).toBe(true)
    const complete = {
      id: 'A01',
      coverage: 'complete',
      criteria: [criterionA01],
      repoEvidence: [testRef],
      candidateEvidence: [],
    }
    expect(statusOf(validateEvidenceManifest(manifest([complete]), io), 'A01')).toMatchObject({
      status: STATUS.invalid,
      reasons: ['complete coverage requires an execution-reference'],
    })
  })

  test('a declared title must exist as a regular, bounded file at the pinned revision', () => {
    const { entry } = completeA01()
    const cases: Array<[RepositoryIo, string]> = [
      [fixtureIo({ checkouts: { adea: checkoutFake({ blobs: {} }) } }), 'does not exist at'],
      [
        fixtureIo({
          checkouts: {
            adea: checkoutFake({
              blobs: { [`${SHA}:${TEST_PATH}`]: { content: 'x', regular: false } },
            }),
          },
        }),
        'is not a regular file',
      ],
      [
        fixtureIo({
          checkouts: {
            adea: checkoutFake({
              blobs: { [`${SHA}:${TEST_PATH}`]: { content: 'x', size: MAX_EVIDENCE_BYTES + 1 } },
            }),
          },
        }),
        'exceeds',
      ],
      [
        fixtureIo({
          checkouts: {
            adea: checkoutFake({
              blobs: { [`${SHA}:${TEST_PATH}`]: { content: "test('other', () => {})" } },
            }),
          },
        }),
        'is not declared',
      ],
    ]
    for (const [badIo, message] of cases) {
      const report = validateEvidenceManifest(manifest([entry]), badIo)
      expect(statusOf(report, 'A01').reasons[0]).toContain(message)
    }
  })

  test('an execution must be exact: pinned revision, exit code 0, status passed, and the claimed repository', () => {
    const cases: Array<[RunOptions, string]> = [
      [{ executedAtHead: OTHER_SHA }, 'is not the pinned'],
      [{ envelope: { exitCode: 1 } }, 'exit code is 1, not 0'],
      [{ envelope: { status: 'failed' } }, 'status is failed'],
      [{ envelope: { repository: 'control-plane' } }, 'names repository control-plane'],
      [{ envelope: { sourceSha: OTHER_SHA } }, `pins ${OTHER_SHA}`],
      [{ envelope: { ids: ['A02'] } }, 'does not list A01'],
    ]
    for (const [options, message] of cases) {
      const run = runFor('artifacts/a01-run', options)
      const { entry, io } = completeA01({ run })
      expect(statusOf(validateEvidenceManifest(manifest([entry]), io), 'A01').reasons[0]).toContain(
        message
      )
    }
  })

  test('the envelope must match its claimed summary, pin its hash, and list the title as passing', () => {
    const { entry, io } = completeA01()
    const tamperedHash = {
      ...entry,
      repoEvidence: [testRef, { ...entry.repoEvidence[1], sha256: '0'.repeat(64) }],
    }
    expect(
      statusOf(validateEvidenceManifest(manifest([tamperedHash]), io), 'A01').reasons[0]
    ).toContain('does not match sha256')

    const miscounted = runFor('artifacts/a01-run', { envelope: { summary: { pass: 2, fail: 0 } } })
    const { entry: e2, io: io2 } = completeA01({ run: miscounted })
    expect(statusOf(validateEvidenceManifest(manifest([e2]), io2), 'A01').reasons[0]).toContain(
      'do not match its summary'
    )

    const failing = runFor('artifacts/a01-run', { failing: [TEST_TITLE] })
    const { entry: e3, io: io3 } = completeA01({ run: failing })
    expect(statusOf(validateEvidenceManifest(manifest([e3]), io3), 'A01').reasons).toEqual([
      'no test-reference is a passing title in its receipt',
    ])
  })

  test('two runs of one file must agree: a passing run cannot hide a failing title', () => {
    const passing = runFor('artifacts/a01-run-1')
    const failing = runFor('artifacts/a01-run-2', { failing: [TEST_TITLE] })
    const { entry, io } = completeA01({ run: passing, extra: failing.files })
    const twoRuns = { ...entry, repoEvidence: [testRef, failing.ref, passing.ref] }
    expect(statusOf(validateEvidenceManifest(manifest([twoRuns]), io), 'A01').reasons).toEqual([
      'no test-reference is a passing title in its receipt',
    ])
  })

  test('a commented testcase cannot verify a complete criterion', () => {
    const run = runFor('artifacts/a01-run', {
      envelope: {
        junit: `<testsuites><testsuite><!-- <testcase name="${TEST_TITLE}"/> --></testsuite></testsuites>`,
      },
    })
    const { entry, io } = completeA01({ run })
    const result = statusOf(validateEvidenceManifest(manifest([entry]), io), 'A01')
    expect(result.status).toBe(STATUS.invalid)
    expect(result.reasons.join(' ')).toContain('junit is not JUnit testcases')
  })
})

describe('complete and partial coverage', () => {
  test('a complete entry is repo-verified only when every declared test passed and each criterion is evidenced', () => {
    const { entry, io } = completeA01()
    expect(statusOf(validateEvidenceManifest(manifest([entry]), io), 'A01').status).toBe(
      STATUS.repoVerified
    )

    const declaredOnly = {
      ...entry,
      repoEvidence: [...entry.repoEvidence, { ...testRef, name: 'declared but never run' }],
    }
    const withDeclared: RepositoryIo = {
      ...io,
      checkout: () =>
        checkoutFake({
          blobs: {
            [`${SHA}:${TEST_PATH}`]: {
              content: `test('${TEST_TITLE}', () => {})\ntest('declared but never run', () => {})`,
            },
          },
        }),
    }
    expect(
      statusOf(validateEvidenceManifest(manifest([declaredOnly]), withDeclared), 'A01').reasons
    ).toEqual([
      `test-reference is not a passing title in its receipt: adea:${TEST_PATH} "declared but never run"`,
    ])

    const unevidenced = {
      ...entry,
      criteria: [
        {
          text: 'a criterion no test covers',
          tests: [{ repository: 'adea', path: TEST_PATH, name: 'missing' }],
        },
      ],
    }
    expect(statusOf(validateEvidenceManifest(manifest([unevidenced]), io), 'A01').reasons).toEqual([
      'criterion not evidenced by runner-verified tests: a criterion no test covers',
    ])
  })

  test('a partial entry stays pending, counts runner-verified and source-only titles, and cannot carry candidates', () => {
    const { entry, io } = completeA01()
    const partial = {
      ...entry,
      coverage: 'partial',
      criteria: undefined,
      gaps: ['not all criteria covered'],
    }
    expect(statusOf(validateEvidenceManifest(manifest([partial]), io), 'A01')).toMatchObject({
      status: STATUS.pending,
      reasons: [
        'runner-verified titles: 1, source-text-only titles: 0 (weaker)',
        'gap: not all criteria covered',
      ],
    })
    const withCandidate = {
      ...partial,
      candidateEvidence: [{ kind: 'candidate-reference', path: 'x.json', sha256: '0'.repeat(64) }],
    }
    expect(
      statusOf(validateEvidenceManifest(manifest([withCandidate]), io), 'A01').reasons
    ).toEqual(['partial coverage cannot carry candidate evidence'])
  })
})

describe('candidate records', () => {
  test('a candidate is compatible only with the pinned sources, a listed contract, exit 0, and an all-passing receipt', () => {
    const cand = candidateFor('artifacts/pkg-1')
    const { entry, io } = completeA01({ extra: cand.files })
    const withCandidate = { ...entry, candidateEvidence: [cand.ref] }
    expect(statusOf(validateEvidenceManifest(manifest([withCandidate]), io), 'A01').status).toBe(
      STATUS.candidateCompatible
    )

    const cases: Array<[ReturnType<typeof candidateFor>, string]> = [
      [
        candidateFor('artifacts/pkg-1', { contractVersion: 'pi-durable-2025-01' }),
        'is not compatible',
      ],
      [candidateFor('artifacts/pkg-1', { envelope: { exitCode: 1 } }), 'exit code is 1'],
      [
        candidateFor('artifacts/pkg-1', { failing: [TEST_TITLE] }),
        'test result is not all passing',
      ],
      [candidateFor('artifacts/pkg-1', { channel: 'staging' }), 'is not packaged or deployed'],
    ]
    for (const [bad, message] of cases) {
      const { entry: e, io: i } = completeA01({ extra: bad.files })
      const report = validateEvidenceManifest(manifest([{ ...e, candidateEvidence: [bad.ref] }]), i)
      expect(statusOf(report, 'A01').reasons[0]).toContain(message)
      expect(report.ok).toBe(false)
    }
  })
})

describe('bounded reads and provenance on real git and working files', () => {
  test('committed blobs: regular files read, symlinks and oversized blobs are not regular or are bounded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-evidence-io-'))
    try {
      const repo = join(dir, 'repo')
      mkdirSync(repo)
      const git = (args: string[]) =>
        spawnSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'f',
            GIT_AUTHOR_EMAIL: 'f@example.invalid',
            GIT_COMMITTER_NAME: 'f',
            GIT_COMMITTER_EMAIL: 'f@example.invalid',
          },
        })
      git(['init', '-q'])
      writeFileSync(join(repo, 'a.test.ts'), "test('committed', () => {})\n")
      writeFileSync(join(repo, 'big.test.ts'), 'x'.repeat(MAX_EVIDENCE_BYTES + 1))
      symlinkSync(join(dir, 'outside.test.ts'), join(repo, 'link.test.ts'))
      git(['add', '-A'])
      git(['commit', '-q', '-m', 'fixture'])
      const sha = git(['rev-parse', 'HEAD']).stdout.trim()
      const rootSha = git(['rev-list', '--max-parents=0', sha]).stdout.trim()
      const checkout = checkoutOf(repositoryIo({ adea: repo }))
      expect(checkout.commitExists(sha)).toBe(true)
      expect(checkout.commitExists('5'.repeat(40))).toBe(false)
      expect(checkout.rootCommits(sha)).toEqual([rootSha])
      expect(checkout.blobAtSha(sha, 'a.test.ts')).toMatchObject({ regular: true })
      expect(checkout.blobAtSha(sha, 'link.test.ts')).toMatchObject({ regular: false })
      expect(blobOf(checkout, sha, 'big.test.ts').size).toBeGreaterThan(MAX_EVIDENCE_BYTES)
      expect(checkout.blobAtSha(sha, 'missing.test.ts')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('working files: outside symlinks, directories, oversized files, and missing files are refused before any read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-evidence-work-'))
    try {
      const home = join(dir, 'home')
      const outside = join(dir, 'outside')
      mkdirSync(join(home, 'sub'), { recursive: true })
      mkdirSync(outside)
      writeFileSync(join(home, 'run.json'), '{}')
      writeFileSync(join(home, 'big.json'), 'x'.repeat(MAX_EVIDENCE_BYTES + 1))
      writeFileSync(join(outside, 'secret.json'), '{}')
      symlinkSync(join(outside, 'secret.json'), join(home, 'escape.json'))
      symlinkSync(join(home, 'run.json'), join(home, 'inside.json'))
      const io = repositoryIo({ adea: home })
      expect(io.workingFile('run.json')).toMatchObject({ regular: true, size: 2 })
      expect(io.workingFile('inside.json')).toMatchObject({ regular: true })
      expect(io.workingFile('escape.json')).toEqual({ outside: true })
      expect(io.workingFile('sub')).toMatchObject({ regular: false })
      expect(workingFileOf(io, 'big.json').size).toBeGreaterThan(MAX_EVIDENCE_BYTES)
      expect(io.workingFile('missing.json')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('each repository key reads only its own mapped checkout, and the home key is required', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-evidence-multi-'))
    try {
      const make = (name: string) => {
        const repo = join(dir, name)
        mkdirSync(repo)
        spawnSync('git', ['init', '-q'], { cwd: repo })
        writeFileSync(join(repo, 'x.test.ts'), name)
        spawnSync('git', ['add', '-A'], { cwd: repo })
        spawnSync(
          'git',
          ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-q', '-m', name],
          { cwd: repo }
        )
        return {
          repo,
          sha: spawnSync('git', ['rev-parse', 'HEAD'], {
            cwd: repo,
            encoding: 'utf8',
          }).stdout.trim(),
        }
      }
      const a = make('adea')
      const b = make('cp')
      const io = repositoryIo({ adea: a.repo, 'control-plane': b.repo })
      expect(checkoutOf(io, 'adea').commitExists(a.sha)).toBe(true)
      expect(checkoutOf(io, 'adea').commitExists(b.sha)).toBe(false)
      expect(checkoutOf(io, 'control-plane').commitExists(b.sha)).toBe(true)
      expect(io.checkout('unmapped')).toBeNull()
      expect(() => repositoryIo({ 'control-plane': dir })).toThrow('repository mapping needs adea')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** Run a command that must fail, and return its error. Throws if it succeeds. */
const failureOf = (run: () => unknown): CommandError => {
  try {
    run()
  } catch (error) {
    if (error instanceof CommandError) return error
    throw error
  }
  throw new Error('expected the command to fail')
}

/**
 * The committed manifest narrowed to the adea repository, for a test whose fake or
 * file-served git can only serve adea. Every reference to another repository goes with it.
 */
const ownedByAdea = (reference: { repository: string }) => reference.repository === 'adea'
const adeaOnly = (declared: ManifestDocument) => ({
  ...declared,
  repositories: { adea: declared.repositories.adea },
  entries: declared.entries.map((entry) => ({
    ...entry,
    ...(entry.repoEvidence && { repoEvidence: entry.repoEvidence.filter(ownedByAdea) }),
    ...(entry.candidateEvidence && {
      candidateEvidence: entry.candidateEvidence.filter(ownedByAdea),
    }),
    ...(entry.sourceReferences && { sourceReferences: entry.sourceReferences.filter(ownedByAdea) }),
    ...(entry.criteria && {
      criteria: entry.criteria
        .map((criterion) => ({ ...criterion, tests: criterion.tests.filter(ownedByAdea) }))
        .filter((criterion) => criterion.tests.length > 0),
    }),
  })),
})

describe('bounded git subprocesses (fail closed)', () => {
  const fakeDirs: string[] = []
  // A stand-in git: a shell script with the given body. Every fake is removed after the block.
  const fakeGit = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-evidence-fake-git-'))
    fakeDirs.push(dir)
    const path = join(dir, 'git')
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  afterAll(() => {
    for (const dir of fakeDirs) rmSync(dir, { recursive: true, force: true })
  })
  const committed = JSON.parse(
    readFileSync(resolve(root, 'docs/plans/m18-evidence-manifest.json'), 'utf8')
  )
  const { sourceSha: pin, rootCommit } = committed.repositories.adea
  // An `ls-tree -l -z` entry for the requested path: a five-byte regular blob.
  const LISTING = 'printf \'100644 blob 0000000000000000000000000000000000000000 5\\t%s\\0\' "$6"'

  test('a command that succeeds returns its output', () => {
    expect(
      runCommand(process.execPath, ['-e', "process.stdout.write('ok')"], { timeoutMs: 20_000 })
    ).toBe('ok')
  })

  test('a nonzero exit keeps its status and stderr', () => {
    const error = failureOf(() =>
      runCommand(process.execPath, ['-e', "process.stderr.write('boom'); process.exit(3)"], {
        timeoutMs: 20_000,
      })
    )
    expect(error).toBeInstanceOf(CommandError)
    expect(error.code).toBe('nonzero')
    expect(error.status).toBe(3)
    expect(error.stderr).toContain('boom')
  })

  test('a command past its deadline is killed and reported as a timeout', () => {
    const started = Date.now()
    const error = failureOf(() =>
      runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 })
    )
    expect(error.code).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  test('a grandchild that holds the output open cannot keep the call past its deadline', () => {
    const script =
      "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000)"
    const started = Date.now()
    const error = failureOf(() => runCommand(process.execPath, ['-e', script], { timeoutMs: 300 }))
    expect(error.code).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(6_000)
  })

  test('a command that cannot start is a spawn error', () => {
    const error = failureOf(() =>
      runCommand('adea-evidence-no-such-command', ['status'], { timeoutMs: 5_000 })
    )
    expect(error.code).toBe('spawn')
  })

  test('output beyond the limit is refused, not truncated', () => {
    const error = failureOf(() =>
      runCommand(process.execPath, ['-e', "process.stdout.write('x'.repeat(4096))"], {
        timeoutMs: 20_000,
        maxBuffer: 1024,
      })
    )
    expect(error.code).toBe('output')
  })

  test('an absent commit is false, but a failed read is an error', () => {
    const absent = fakeGit('echo "fatal: Not a valid object name $2" >&2\nexit 128')
    expect(gitCheckout(root, { git: absent }).commitExists(pin)).toBe(false)
    const failing = fakeGit('echo "fatal: could not fetch" >&2\nexit 2')
    expect(failureOf(() => gitCheckout(root, { git: failing }).commitExists(pin)).code).toBe(
      'nonzero'
    )
  })

  test('a hung git step fails closed within its deadline', () => {
    const hung = fakeGit('exec sleep 30')
    const started = Date.now()
    expect(
      failureOf(() => gitCheckout(root, { git: hung, timeoutMs: 300 }).commitExists(pin)).code
    ).toBe('timeout')
    expect(
      failureOf(() => gitCheckout(root, { git: hung, timeoutMs: 300 }).rootCommits(pin)).code
    ).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  test('a failed blob read is an error, not a missing file', () => {
    const git = fakeGit(
      `case "$1" in\n  ls-tree) ${LISTING} ;;\n  cat-file) echo "fatal: could not fetch blob" >&2; exit 2 ;;\n  *) exit 2 ;;\nesac`
    )
    const blob = blobOf(gitCheckout(root, { git }), pin, 'example.test.ts')
    expect(blob).toMatchObject({ regular: true, size: 5 })
    expect(failureOf(() => blob.bytes()).code).toBe('nonzero')
  })

  test('validation reports a failed git read as a schema error, never as a pass', () => {
    const git = fakeGit(
      `case "$1" in\n  cat-file) if [ "$2" = "-e" ]; then exit 0; fi; echo "fatal: could not fetch blob" >&2; exit 2 ;;\n  rev-list) echo ${rootCommit} ;;\n  ls-tree) ${LISTING} ;;\n  *) exit 2 ;;\nesac`
    )
    const io = { ...repositoryIo({ adea: root }), checkout: () => gitCheckout(root, { git }) }
    const report = validateEvidenceManifest(adeaOnly(committed), io)
    expect(report.ok).toBe(false)
    expect(report.results).toEqual([])
    expect(report.schemaErrors[0]).toMatch(/^git read failed \(nonzero\)/)
  })

  test('a failed authorized read removes its temporary clone before it throws', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-evidence-scratch-'))
    try {
      const error = failureOf(() =>
        openAuthorizedCheckout(
          { name: 'adea-ai/adea', rootCommit, sourceSha: pin },
          { remoteBase: 'file:///adea-evidence-no-such-base/', scratch }
        )
      )
      expect(error.message).toContain('cannot read')
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('a hung authorized read is bounded and removes its temporary clone', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-evidence-scratch-'))
    try {
      const hung = fakeGit('exec sleep 30')
      const started = Date.now()
      const error = failureOf(() =>
        openAuthorizedCheckout(
          { name: 'adea-ai/adea', rootCommit, sourceSha: pin },
          { git: hung, timeoutMs: 300, scratch }
        )
      )
      expect(error.message).toContain('timed out after 300 ms')
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

const gitIn = (cwd: string, args: string[]) => {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', ...args],
    { cwd, encoding: 'utf8' }
  )
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

// A shallow CI checkout proves the immutable references through the declared authorized remote.
describe('committed manifest at its pinned commit (authorized read)', () => {
  const committed = JSON.parse(
    readFileSync(resolve(root, 'docs/plans/m18-evidence-manifest.json'), 'utf8')
  )
  const { name, rootCommit, sourceSha: pin } = committed.repositories.adea
  // The production reader: the local checkout when it proves the pin, otherwise a bounded
  // authorized read of the pinned commit from the declared repository. Never a skip.
  const openIo = (declared: ManifestDocument) =>
    repositoryIo({ adea: root }, { manifest: declared, authorized: {} })

  test('the committed manifest validates through the real-git path at any checkout depth', () => {
    const io = openIo(committed)
    try {
      const report = validateEvidenceManifest(committed, io)
      expect(report.schemaErrors).toEqual([])
      expect(report.ok).toBe(true)
      expect(report.counts[STATUS.invalid]).toBe(0)
      expect(report.counts[STATUS.candidateCompatible]).toBe(0)
      const complete = committed.entries.filter(
        (entry: EvidenceEntry) => entry.coverage === 'complete'
      ).length
      expect(report.counts[STATUS.repoVerified]).toBe(complete)
      expect(report.counts[STATUS.pending]).toBe(REQUIRED_IDS.length - complete)
      expect(report.dispositions?.unassigned).toBe(0)
      expect(io.sources().adea).toMatch(/^(local|authorized)/)
    } finally {
      io.close()
    }
  }, 180_000)

  test('authorized reads refuse a pin absent from its declared repository and unknown revisions', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-evidence-authorized-identity-'))
    const remoteRoot = join(scratch, 'remote')
    const remoteBase = `file://${remoteRoot}/`
    const seedRepository = (repository: string) => {
      const work = join(scratch, 'source', repository)
      const bare = join(remoteRoot, `${repository}.git`)
      mkdirSync(work, { recursive: true })
      gitIn(work, ['init', '-q'])
      writeFileSync(join(work, 'controlled.test.ts'), "test('controlled remote', () => {})\n")
      gitIn(work, ['add', '-A'])
      gitIn(work, ['commit', '-q', '-m', 'controlled remote fixture'])
      mkdirSync(dirname(bare), { recursive: true })
      gitIn(scratch, ['clone', '-q', '--bare', work, bare])
      gitIn(bare, ['config', 'uploadpack.allowFilter', 'true'])
      gitIn(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    }

    try {
      seedRepository('adea-ai/control-plane')
      seedRepository('adea-ai/adea')
      const otherRepository = 'adea-ai/control-plane'
      expect(() =>
        openAuthorizedCheckout(
          { name: otherRepository, rootCommit, sourceSha: pin },
          { remoteBase, timeoutMs: 5_000 }
        )
      ).toThrow(`cannot read ${pin} from ${otherRepository}`)

      const unknownRevision = '1'.repeat(40)
      expect(() =>
        openAuthorizedCheckout(
          { name, rootCommit, sourceSha: unknownRevision },
          { remoteBase, timeoutMs: 5_000 }
        )
      ).toThrow(`cannot read ${unknownRevision} from ${name}`)
      expect(rootCommit).toBe('52b1a9c97279925d496f8260f25efc9c968db18b')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 30_000)
})

// Stand-ins for the declared remote and the shallow clone the blind spot describes.
// The pinned tip and no history beyond it, cloned from the source's remote base.
const shallowClone = (
  { base, remoteBase }: { base: string; remoteBase: string },
  label: string
) => {
  const local = join(base, label)
  const result = spawnSync(
    'git',
    ['clone', '-q', '--depth', '1', `${remoteBase}fixture/adea.git`, local],
    {
      encoding: 'utf8',
    }
  )
  if (result.status !== 0) throw new Error(`clone failed: ${result.stderr}`)
  return local
}
const declaration = (commits: string[], overrides: Partial<RepositoryDeclaration> = {}) => ({
  name: 'fixture/adea',
  rootCommit: commits[0],
  sourceSha: commits[2],
  ...overrides,
})

describe('shallow checkout with the pinned root absent', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  // A source repository standing in for the declared remote: three commits, the first being the
  // root. Partial and by-SHA uploads are enabled, as they are on the declared remote.
  const source = () => {
    const base = mkdtempSync(join(tmpdir(), 'adea-evidence-source-'))
    dirs.push(base)
    const work = join(base, 'work')
    mkdirSync(work)
    gitIn(work, ['init', '-q'])
    const commits = ['one', 'two', 'three'].map((body) => {
      writeFileSync(
        join(work, 'x.test.ts'),
        `test('${body}', () => {})\ntest('receipt case', () => {})\n`
      )
      gitIn(work, ['add', '-A'])
      gitIn(work, ['commit', '-q', '-m', body])
      return gitIn(work, ['rev-parse', 'HEAD'])
    })
    mkdirSync(join(base, 'remote', 'fixture'), { recursive: true })
    const remote = join(base, 'remote', 'fixture', 'adea.git')
    gitIn(base, ['clone', '-q', '--bare', work, remote])
    gitIn(remote, ['config', 'uploadpack.allowFilter', 'true'])
    gitIn(remote, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    return { base, commits, remoteBase: `file://${join(base, 'remote')}/` }
  }

  test('a shallow clone cannot prove the pinned root locally', () => {
    const src = source()
    const io = repositoryIo({ adea: shallowClone(src, 'shallow') })
    const checkout = checkoutOf(io)
    expect(checkout.commitExists(src.commits[2])).toBe(true)
    expect(checkout.rootCommits(src.commits[2])).not.toContain(src.commits[0])
  })

  test('the validator refuses a different immutable root through an authorized read', () => {
    const src = source()
    const wrongRoot = '7'.repeat(40)
    const declared = declaration(src.commits, { rootCommit: wrongRoot })
    const input: import('./evidence-manifest.ts').ManifestDocument = {
      ...manifest([], { repositories: { adea: declared } }),
      entries: [],
    }
    const io = repositoryIo(
      { adea: shallowClone(src, 'wrong-immutable-root') },
      { manifest: input, authorized: { remoteBase: src.remoteBase } }
    )
    try {
      const report = validateEvidenceManifest(input, io)
      expect(io.sources().adea).toMatch(/^authorized/)
      expect(report.schemaErrors).toEqual([
        `local checkout for adea is not ${declared.name} (root ${wrongRoot} absent)`,
      ])
      expect(report.ok).toBe(false)
    } finally {
      io.close()
    }
  })

  test('the authorized read proves the root and binds blobs to the pinned commit', () => {
    const src = source()
    const io = repositoryIo(
      { adea: shallowClone(src, 'shallow') },
      {
        manifest: { repositories: { adea: declaration(src.commits) }, entries: [] },
        authorized: { remoteBase: src.remoteBase },
      }
    )
    try {
      const checkout = checkoutOf(io)
      expect(checkout.rootCommits(src.commits[2])).toEqual([src.commits[0]])
      expect(checkout.commitExists(src.commits[2])).toBe(true)
      expect(checkout.commitExists(src.commits[1])).toBe(false)
      const blob = blobOf(checkout, src.commits[2], 'x.test.ts')
      expect(blob.bytes().toString('utf8')).toContain("test('three'")
      expect(() => checkout.blobAtSha(src.commits[1], 'x.test.ts')).toThrow('answers only for')
      expect(io.sources().adea).toBe('authorized (depth 256, history complete)')
    } finally {
      io.close()
    }
  })

  test('repinning the manifest refuses the exact same receipt even when both commits are readable', () => {
    const src = source()
    const local = shallowClone(src, 'repinned-receipt')
    const pinned = src.commits[2]
    const older = src.commits[1]
    const file = 'x.test.ts'
    const name = 'receipt case'
    const reference = { kind: 'test-reference', repository: 'adea', path: file, name }
    const run = runFor('artifacts/receipt', {
      file,
      titles: [name],
      executedAtHead: pinned,
      envelope: { sourceSha: pinned },
    })
    mkdirSync(join(local, 'artifacts'))
    for (const [path, evidence] of Object.entries(run.files)) {
      writeFileSync(join(local, path), evidence.content)
    }

    const { entry } = completeA01({
      run,
      overrides: {
        criteria: [{ text: 'the declared title passed', tests: [reference] }],
        repoEvidence: [reference, run.ref],
      },
    })
    const inspect = (sourceSha: string) => {
      const document: ManifestDocument = {
        ...manifest([entry]),
        repositories: { adea: declaration(src.commits, { sourceSha }) },
        entries: [entry],
      }
      const io = repositoryIo(
        { adea: local },
        { manifest: document, authorized: { remoteBase: src.remoteBase } }
      )
      try {
        const report = validateEvidenceManifest(document, io)
        expect(io.sources().adea).toMatch(/^authorized/)
        expect(report.schemaErrors).toEqual([])
        return report
      } finally {
        io.close()
      }
    }

    const original = inspect(pinned)
    expect(original.ok).toBe(true)
    expect(statusOf(original, 'A01').status).toBe(STATUS.repoVerified)

    const repinned = inspect(older)
    expect(repinned.ok).toBe(false)
    expect(statusOf(repinned, 'A01').reasons).toContain(
      `execution envelope pins ${pinned}, adea pins ${older}`
    )
  })

  test('the read deepens in bounded steps until the root is reached', () => {
    const src = source()
    const session = openAuthorizedCheckout(declaration(src.commits), {
      remoteBase: src.remoteBase,
      depthSteps: [1, 3],
    })
    try {
      expect(session.depth).toBe(3)
      expect(session.found).toBe(true)
      expect(session.checkout.rootCommits(src.commits[2])).toEqual([src.commits[0]])
    } finally {
      session.close()
    }
  })

  test('a root the pin does not have, or a root with parents, is not proven', () => {
    const src = source()
    for (const [label, rootCommit] of [
      ['absent', '5'.repeat(40)],
      ['with-parents', src.commits[1]],
    ]) {
      const io = repositoryIo(
        { adea: shallowClone(src, `shallow-${label}`) },
        {
          manifest: {
            repositories: { adea: declaration(src.commits, { rootCommit }) },
            entries: [],
          },
          authorized: { remoteBase: src.remoteBase },
        }
      )
      try {
        expect(checkoutOf(io).rootCommits(src.commits[2])).toEqual([src.commits[0]])
        expect(checkoutOf(io).rootCommits(src.commits[2])).not.toContain(rootCommit)
      } finally {
        io.close()
      }
    }
  })

  test('the authorized read fetches from the declared remote when no remote base is given', () => {
    const src = source()
    const remote = `${src.remoteBase}fixture/adea.git`
    const session = openAuthorizedCheckout(
      declaration(src.commits, { name: 'elsewhere/not-this', remote }),
      {}
    )
    try {
      expect(session.found).toBe(true)
      expect(session.checkout.rootCommits(src.commits[2])).toEqual([src.commits[0]])
    } finally {
      session.close()
    }
    // An explicit remote base still wins over the declared remote.
    expect(() =>
      openAuthorizedCheckout(declaration(src.commits, { name: 'elsewhere/not-this', remote }), {
        remoteBase: src.remoteBase,
      })
    ).toThrow('cannot read')
  })

  test('an unknown pinned commit fails the authorized read explicitly', () => {
    const src = source()
    expect(() =>
      openAuthorizedCheckout(declaration(src.commits, { sourceSha: '1'.repeat(40) }), {
        remoteBase: src.remoteBase,
      })
    ).toThrow('cannot read')
  })

  test('the depth bound is enforced and reported', () => {
    const src = source()
    expect(() =>
      openAuthorizedCheckout(declaration(src.commits), {
        remoteBase: src.remoteBase,
        depthSteps: [1],
      })
    ).toThrow('depth 1')
  })
})

describe('parseJunit', () => {
  test('rejects malformed XML and ignores testcases inside comments or CDATA', () => {
    expect(parseJunit('<!-- <testcase name="forged"/> -->')).toBeNull()
    expect(parseJunit('<testsuites><testcase name="forged"/><garbage>')).toBeNull()
    expect(parseJunit('<testsuites><![CDATA[<testcase name="forged"/>]]></testsuites>')).toBeNull()
    expect(parseJunit('<testsuites><testcase name="forged"/></testsuites>')).toBeNull()
    expect(parseJunit('<testsuite><testcase name="a" name="b"/></testsuite>')).toBeNull()
    expect(parseJunit('<testsuite><testcase name="a"/></testsuite><testsuite/>')).toBeNull()
    expect(
      parseJunit(
        '<!DOCTYPE testsuites [<!ENTITY x "fake">]><testsuites><testsuite><testcase name="&x;"/></testsuite></testsuites>'
      )
    ).toBeNull()
  })

  test('counts only actual testcases in suites and marks skipped cases as failed', () => {
    const parsed = receiptOf(`<testsuites><testsuite>
      <!-- <testcase name="fake"/> -->
      <testcase name="real" />
      <testcase name="skipped"><skipped /></testcase>
    </testsuite></testsuites>`)
    expect([...parsed.passed]).toEqual(['real'])
    expect([...parsed.failed]).toEqual(['skipped'])
    expect([parsed.passCount, parsed.failCount]).toEqual([1, 1])
  })

  test('rejects outcome elements outside direct testcase children', () => {
    for (const outcome of ['failure', 'error', 'skipped']) {
      expect(
        parseJunit(`<testsuite><${outcome}/><testcase name="required"/></testsuite>`)
      ).toBeNull()
      expect(
        parseJunit(
          `<testsuite><testcase name="required"><wrapper><${outcome}/></wrapper></testcase></testsuite>`
        )
      ).toBeNull()
    }
  })

  test('rejects suite summaries that contradict the parsed testcase outcomes', () => {
    expect(
      parseJunit(
        '<testsuites tests="1" failures="1" errors="0" skipped="0"><testsuite tests="1" failures="0" errors="0" skipped="0"><testcase name="required"/></testsuite></testsuites>'
      )
    ).toBeNull()
    expect(
      parseJunit(
        '<testsuites tests="1" failures="0" errors="0" skipped="0"><testsuite tests="1" failures="1" errors="0" skipped="0"><testcase name="required"/></testsuite></testsuites>'
      )
    ).toBeNull()
    expect(
      parseJunit(
        '<testsuites tests="1.5"><testsuite tests="1"><testcase name="required"/></testsuite></testsuites>'
      )
    ).toBeNull()
    for (const [outcome, counter] of [
      ['failure', 'failures'],
      ['error', 'errors'],
      ['skipped', 'skipped'],
    ]) {
      expect(
        parseJunit(
          `<testsuites tests="1" ${counter}="0"><testsuite tests="1" ${counter}="0"><testcase name="required"><${outcome}/></testcase></testsuite></testsuites>`
        )
      ).toBeNull()
    }

    const parsed = receiptOf(`<testsuites tests="2" failures="1" errors="0" skipped="0">
      <testsuite tests="2" failures="1" errors="0" skipped="0">
        <testcase name="passed" />
        <testsuite tests="1" failures="1" errors="0" skipped="0">
          <testcase name="failed"><failure message="expected" /></testcase>
        </testsuite>
      </testsuite>
    </testsuites>`)
    expect([...parsed.passed]).toEqual(['passed'])
    expect([...parsed.failed]).toEqual(['failed'])
  })

  test('counts repeated and mixed outcome elements once per testcase category', () => {
    for (const [outcome, counter] of [
      ['failure', 'failures'],
      ['error', 'errors'],
      ['skipped', 'skipped'],
    ]) {
      const repeated = parseJunit(
        `<testsuites tests="1" ${counter}="1"><testsuite tests="1" ${counter}="1"><testcase name="repeated"><${outcome}/><${outcome}/></testcase></testsuite></testsuites>`
      )
      expect(repeated?.failCount).toBe(1)
      expect(repeated?.passed.size).toBe(0)
      expect(repeated?.failed.has('repeated')).toBe(true)
      expect(
        parseJunit(
          `<testsuites tests="1" ${counter}="2"><testsuite tests="1" ${counter}="2"><testcase name="repeated"><${outcome}/><${outcome}/></testcase></testsuite></testsuites>`
        )
      ).toBeNull()
    }

    const mixed = parseJunit(`<testsuites tests="1" failures="1" errors="1" skipped="1">
      <testsuite tests="1" failures="1" errors="1" skipped="1">
        <testcase name="mixed"><failure/><failure/><error/><skipped/><skipped/></testcase>
      </testsuite>
    </testsuites>`)
    expect(mixed?.failCount).toBe(1)
    expect(mixed?.failed.has('mixed')).toBe(true)
  })

  test('separates passing and failing testcases, unescapes names, and counts duplicates per testcase', () => {
    const parsed = receiptOf(`<testsuites><testsuite>
      <testcase name="ok &amp; fine" time="0.1" />
      <testcase name="it&apos;s &quot;quoted&quot; &gt; x" time="0.1"></testcase>
      <testcase name="broken" time="0.1"><failure message="x"/></testcase>
      <testcase name="errored" time="0.1"><error message="x"/></testcase>
      <testcase name="same" time="0.1" />
      <testcase name="same" time="0.1" />
    </testsuite></testsuites>`)
    expect([...parsed.passed].toSorted()).toEqual(['it\'s "quoted" > x', 'ok & fine', 'same'])
    expect([...parsed.failed].toSorted()).toEqual(['broken', 'errored'])
    expect([parsed.passCount, parsed.failCount]).toEqual([4, 2])
    expect(parseJunit('<testsuites></testsuites>')).toBeNull()
  })
})

describe('cross-repository identity', () => {
  const OTHER_ROOT = '8'.repeat(40)
  const manifestWithControlPlane = (entries: unknown[]) =>
    manifest(entries, {
      repositories: {
        adea: ADEA,
        'control-plane': {
          name: 'adea-ai/control-plane',
          rootCommit: OTHER_ROOT,
          sourceSha: OTHER_SHA,
        },
      },
    })
  const controlPlane = (blobs: Record<string, FakeBlob>) =>
    checkoutFake({ commits: [OTHER_SHA], roots: { [OTHER_SHA]: [OTHER_ROOT] }, blobs })

  test('a passing receipt in one repository never verifies the same path and title in another', () => {
    const run = runFor('artifacts/a01-run')
    const io = fixtureIo({
      checkouts: {
        adea: checkoutFake({ blobs: testBlobs() }),
        'control-plane': controlPlane({
          [`${OTHER_SHA}:${TEST_PATH}`]: { content: `test('${TEST_TITLE}', () => {})` },
        }),
      },
      working: run.files,
    })
    const crossTest = {
      kind: 'test-reference',
      repository: 'control-plane',
      path: TEST_PATH,
      name: TEST_TITLE,
    }
    const entry = {
      id: 'A01',
      coverage: 'complete',
      criteria: [
        {
          text: 'the control-plane copy is evidenced',
          tests: [{ repository: 'control-plane', path: TEST_PATH, name: TEST_TITLE }],
        },
      ],
      repoEvidence: [testRef, crossTest, run.ref],
      candidateEvidence: [],
    }
    const report = validateEvidenceManifest(manifestWithControlPlane([entry]), io)
    expect(statusOf(report, 'A01').reasons).toEqual([
      `test-reference is not a passing title in its receipt: control-plane:${TEST_PATH} "${TEST_TITLE}"`,
      'criterion not evidenced by runner-verified tests: the control-plane copy is evidenced',
    ])
    expect(report.ok).toBe(false)
  })

  test('a candidate must pin the source of every repository an id cites, including source references', () => {
    const run = runFor('artifacts/a01-run')
    const candidate = candidateFor('pkg-1')
    const io = fixtureIo({
      checkouts: {
        adea: checkoutFake({ blobs: testBlobs() }),
        'control-plane': controlPlane({ [`${OTHER_SHA}:src/source.ts`]: { content: 'export {}' } }),
      },
      working: { ...run.files, ...candidate.files },
    })
    const entry = {
      id: 'A01',
      coverage: 'complete',
      criteria: [criterionA01],
      repoEvidence: [testRef, run.ref],
      sourceReferences: [{ repository: 'control-plane', path: 'src/source.ts' }],
      candidateEvidence: [candidate.ref],
    }
    const report = validateEvidenceManifest(manifestWithControlPlane([entry]), io)
    expect(statusOf(report, 'A01').reasons).toEqual([
      `candidate pkg-1 does not declare sources.control-plane = ${OTHER_SHA}`,
    ])
    expect(report.ok).toBe(false)
  })

  test('an envelope copied from another repository cannot back this repository’s execution', () => {
    const run = runFor('artifacts/a01-run')
    const io = fixtureIo({
      checkouts: {
        adea: checkoutFake({ blobs: testBlobs() }),
        'control-plane': controlPlane({
          [`${OTHER_SHA}:${TEST_PATH}`]: { content: `test('${TEST_TITLE}', () => {})` },
        }),
      },
      working: run.files,
    })
    const entry = {
      id: 'A01',
      coverage: 'complete',
      criteria: [
        {
          text: 'the control-plane copy is evidenced',
          tests: [{ repository: 'control-plane', path: TEST_PATH, name: TEST_TITLE }],
        },
      ],
      repoEvidence: [
        { kind: 'test-reference', repository: 'control-plane', path: TEST_PATH, name: TEST_TITLE },
        { ...run.ref, repository: 'control-plane' },
      ],
      candidateEvidence: [],
    }
    const report = validateEvidenceManifest(manifestWithControlPlane([entry]), io)
    expect(statusOf(report, 'A01').reasons).toEqual([
      'execution envelope names repository adea, reference names control-plane',
    ])
    expect(report.ok).toBe(false)
  })

  test('a candidate covers a criterion only through its own repository and file', () => {
    const run = runFor('artifacts/a01-run')
    const own = candidateFor('pkg-adea', { sources: { adea: SHA, 'control-plane': OTHER_SHA } })
    const other = candidateFor('pkg-cp', {
      sources: { adea: SHA, 'control-plane': OTHER_SHA },
      repository: 'control-plane',
    })
    const io = fixtureIo({
      checkouts: {
        adea: checkoutFake({ blobs: testBlobs() }),
        'control-plane': controlPlane({
          [`${OTHER_SHA}:src/source.ts`]: { content: 'export {}' },
        }),
      },
      working: { ...run.files, ...own.files, ...other.files },
    })
    const entry = {
      id: 'A01',
      coverage: 'complete',
      criteria: [criterionA01],
      repoEvidence: [testRef, run.ref],
      sourceReferences: [{ repository: 'control-plane', path: 'src/source.ts' }],
      candidateEvidence: [],
    }
    const covered = validateEvidenceManifest(
      manifestWithControlPlane([{ ...entry, candidateEvidence: [own.ref] }]),
      io
    )
    expect(statusOf(covered, 'A01').status).toBe(STATUS.candidateCompatible)

    const uncovered = validateEvidenceManifest(
      manifestWithControlPlane([{ ...entry, candidateEvidence: [other.ref] }]),
      io
    )
    expect(statusOf(uncovered, 'A01')).toMatchObject({
      status: STATUS.repoVerified,
      reasons: [
        `candidate evidence does not cover criterion test adea:${TEST_PATH} "${TEST_TITLE}"`,
      ],
    })
  })
})
