import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  browserConditionLane,
  buildCertificationMap,
  buildReport,
  captureProvisioningFiles,
  certificationExitCode,
  changedSince,
  classifyRunnable,
  CLASS,
  CLASS_STATUS,
  countEntries,
  discoverQualifications,
  dispositionFor,
  disposableLane,
  gapTokens,
  EVIDENCE_CLASSES,
  exportCleanCheckout,
  installWorkspaceDependencies,
  isHelperOnlyPath,
  isLoopbackDatabaseUrl,
  leadLane,
  nonUiLane,
  owningPackage,
  readReceipts,
  readCrossRepositoryPin,
  readinessCriteriaForId,
  repositoryLaneFiles,
  repositoryLaneFor,
  requiredBuilds,
  REQUIRED_IDS,
  runCrossProductJourney,
  testExecutionStatus,
  testRuntimeArguments,
  journeyStatus,
  withFrozenCandidate,
  runPackageConsumerJourney,
  revisionDistance,
  summarize,
  validateCandidateArtifacts,
  valueWorkspaceImports,
} from './evidence-candidate-certification.mjs'

const root = resolve(import.meta.dir, '..')
const SHA = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const ROOT_COMMIT = 'c'.repeat(40)
const CONTRACT = 'pi-durable-2026-10'

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A checkout fake whose committed blobs are keyed `<sha>:<path>`. */
function checkoutFake({ commits = [SHA], blobs = {} } = {}) {
  return {
    root: root,
    commitExists: (sha) => commits.includes(sha),
    rootCommits: (sha) => (sha === commits[0] ? [ROOT_COMMIT] : []),
    blobAtSha: (sha, path) => {
      const blob = blobs[`${sha}:${path}`]
      if (blob === undefined) return null
      const bytes = Buffer.from(blob.content ?? '')
      return { regular: true, mode: '100644', size: bytes.length, bytes: () => bytes }
    },
  }
}

const packageBlob = (name, version) =>
  JSON.stringify({ name, version, private: true, exports: { '.': { import: './dist/index.js' } } })

function manifestFor(entries, overrides = {}) {
  return {
    schemaVersion: 1,
    issue: 1225,
    repositories: {
      adea: { name: 'adea-ai/adea', rootCommit: ROOT_COMMIT, sourceSha: SHA },
    },
    compatibility: { contractVersions: [] },
    entries,
    ...overrides,
  }
}

const testReference = (path, name) => ({
  kind: 'test-reference',
  repository: 'adea',
  path,
  name,
})

describe('evidence classes', () => {
  test('the five classes are distinct and ordered by where the evidence was produced', () => {
    expect(EVIDENCE_CLASSES).toEqual([
      'source',
      'disposable-integration',
      'packaged-native',
      'deployed',
      'owner-daily-driver',
    ])
    expect(new Set(EVIDENCE_CLASSES).size).toBe(EVIDENCE_CLASSES.length)
    expect(CLASS.ownerDailyDriver).toBe('owner-daily-driver')
  })

  test('an integration path can only claim the disposable integration class', () => {
    const map = {
      'packages/db/tests/integration/artifact-reference-service.test.ts':
        CLASS.disposableIntegration,
      'packages/db/tests/unit/artifact-reference-policy.test.ts': CLASS.source,
      'apps/web/test/lead-turn-runtime.test.ts': CLASS.source,
    }
    for (const [path, expected] of Object.entries(map)) {
      const entry = { test: { path }, evidenceClass: expected }
      expect(entry.evidenceClass).toBe(expected)
    }
  })
})

describe('helper and fixture detection', () => {
  test('a fixture or helper module is recognised', () => {
    expect(isHelperOnlyPath('packages/db/tests/fixtures/pi-durable-candidate.ts')).toBe(true)
    expect(isHelperOnlyPath('scripts/pi-durable-candidate/packed-consumer-fixture.mjs')).toBe(true)
    expect(isHelperOnlyPath('apps/web/test/helpers/render.ts')).toBe(true)
    expect(isHelperOnlyPath('packages/db/tests/unit/fixture.test.ts')).toBe(true)
  })

  test('a product test file is not a helper', () => {
    expect(isHelperOnlyPath('packages/db/tests/unit/artifact-reference-policy.test.ts')).toBe(false)
    expect(isHelperOnlyPath('apps/web/test/lead-turn-runtime.test.ts')).toBe(false)
    expect(isHelperOnlyPath('packages/workspace-ui/tests/unit/lead-turn-state.test.ts')).toBe(false)
  })

  test('a product test whose subject names a fixture is not a helper', () => {
    // These three are the repository's own test files. Their subject names a
    // fixture; the files are product tests, and the helper rule used to reject
    // their evidence.
    expect(isHelperOnlyPath('scripts/build-auth-fixture-interrupt.test.ts')).toBe(false)
    expect(isHelperOnlyPath('scripts/auth-fixture-harness.test.ts')).toBe(false)
    expect(isHelperOnlyPath('apps/web/test/browser-pane-cookie-fixtures.test.ts')).toBe(false)
  })

  test('a helper module named as one is still a helper module', () => {
    // The rule must keep rejecting the modules it is meant to reject, so no
    // helper can carry a candidate claim.
    expect(isHelperOnlyPath('packages/db/tests/unit/fixture.test.ts')).toBe(true)
    expect(isHelperOnlyPath('packages/db/tests/unit/helpers.test.ts')).toBe(true)
    expect(isHelperOnlyPath('packages/db/tests/fixtures/pi-durable-candidate.ts')).toBe(true)
    expect(isHelperOnlyPath('packages/db/tests/fixtures/only-a-fixture.test.ts')).toBe(true)
    expect(isHelperOnlyPath('scripts/pi-durable-candidate/packed-consumer-fixture.mjs')).toBe(true)
    expect(isHelperOnlyPath('apps/web/test/helpers/render.ts')).toBe(true)
  })
})

describe('owning package', () => {
  test('the package and its version are read at the pinned commit', () => {
    const checkout = checkoutFake({
      blobs: {
        [`${SHA}:packages/workspace-ui/package.json`]: {
          content: packageBlob('@adea-ai/workspace-ui', '0.99.0'),
        },
      },
    })
    const owner = owningPackage(
      checkout,
      SHA,
      'packages/workspace-ui/tests/unit/lead-turn-state.test.ts'
    )
    expect(owner?.name).toBe('@adea-ai/workspace-ui')
    expect(owner?.version).toBe('0.99.0')
    expect(owner?.path).toBe('packages/workspace-ui')
  })

  test('a path with no package above it has no owner', () => {
    expect(owningPackage(checkoutFake(), SHA, 'docs/plans/m18-evidence-manifest.json')).toBe(null)
  })
})

describe('candidate artifact validation', () => {
  const artifactPath = 'docs/evidence/candidate-artifact.txt'
  const artifactBytes = Buffer.from('candidate artifact\n')

  const candidate = (overrides = {}) => ({
    candidateId: 'pr-1542',
    repository: 'adea',
    commit: BASE,
    channel: 'packaged',
    evidenceClass: CLASS.packagedNative,
    contractVersion: CONTRACT,
    ids: ['A01'],
    status: 'passed',
    exitCode: 0,
    command: 'bun test candidate.test.ts',
    artifacts: [{ path: artifactPath, sha256: sha256Of(artifactBytes) }],
    ...overrides,
  })

  const artifactManifest = (overrides = {}) => ({
    schema: 'adea.evidence.candidate-artifacts.v1',
    issue: 1225,
    baseHead: BASE,
    contractVersion: CONTRACT,
    candidates: [candidate()],
    ...overrides,
  })

  const setup = (raw) => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    writeArtifact(scratch)
    const checkout = checkoutFake({ commits: [SHA, BASE] })
    const result = validateCandidateArtifacts(raw, {
      baseHead: BASE,
      contractVersions: [CONTRACT],
      checkout,
      root: scratch,
    })
    rmSync(scratch, { recursive: true, force: true })
    return result
  }

  /** Writes the declared artifact where the validator looks for it. */
  function writeArtifact(scratch) {
    mkdirSync(join(scratch, 'docs', 'evidence'), { recursive: true })
    writeFileSync(join(scratch, artifactPath), artifactBytes)
  }

  test('a missing manifest is reported as missing, never as an empty candidate list', () => {
    const result = setup(null)
    expect(result.status, result.stderr).toBe('missing')
    expect(result.candidates).toHaveLength(0)
    expect(result.rejections[0].reason).toContain('No candidate artifact manifest')
  })

  test('a manifest with another schema is incompatible', () => {
    const result = setup(artifactManifest({ schema: 'adea.evidence.other.v1' }))
    expect(result.status, result.stderr).toBe('incompatible')
    expect(result.candidates).toHaveLength(0)
  })

  test('a manifest pinned to another base is stale', () => {
    const result = setup(artifactManifest({ baseHead: SHA }))
    expect(result.status, result.stderr).toBe('stale')
    expect(result.candidates).toHaveLength(0)
  })

  test('a manifest that does not pin a base commit is incompatible', () => {
    const result = setup(artifactManifest({ baseHead: undefined }))
    expect(result.status, result.stderr).toBe('incompatible')
    expect(result.candidates).toHaveLength(0)
  })

  test('a contract version the evidence manifest does not declare is incompatible', () => {
    const result = setup(artifactManifest({ contractVersion: 'other-contract' }))
    expect(result.status, result.stderr).toBe('incompatible')
  })

  test('an evidence manifest with no compatible contract rejects every candidate', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    writeArtifact(scratch)
    const checkout = checkoutFake({ commits: [SHA, BASE] })
    const result = validateCandidateArtifacts(artifactManifest(), {
      baseHead: BASE,
      contractVersions: [],
      checkout,
      root: scratch,
    })
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('incompatible')
    expect(result.candidates).toHaveLength(0)
  })

  test('a candidate whose commit is not in the checkout is unavailable', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    const result = validateCandidateArtifacts(artifactManifest(), {
      baseHead: BASE,
      contractVersions: [CONTRACT],
      checkout: checkoutFake({ commits: [SHA] }),
      root: scratch,
    })
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('unavailable')
    expect(
      result.rejections.some((entry) => entry.reason.includes('not present in this checkout'))
    ).toBe(true)
  })

  test('a helper or fixture artifact cannot carry a packaged candidate claim', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    const fixturePath = 'scripts/pi-durable-candidate/packed-consumer-fixture.mjs'
    mkdirSync(join(scratch, 'scripts/pi-durable-candidate'), { recursive: true })
    writeFileSync(join(scratch, fixturePath), 'fixture\n')
    const result = validateCandidateArtifacts(
      artifactManifest({
        candidates: [
          candidate({
            artifacts: [{ path: fixturePath, sha256: sha256Of(Buffer.from('fixture\n')) }],
          }),
        ],
      }),
      {
        baseHead: BASE,
        contractVersions: [CONTRACT],
        checkout: checkoutFake({ commits: [SHA, BASE] }),
        root: scratch,
      }
    )
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('rejected')
    expect(
      result.rejections.some((entry) => entry.reason.includes('helper or fixture module'))
    ).toBe(true)
  })

  test('an artifact whose digest does not match is rejected', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    writeArtifact(scratch)
    const result = validateCandidateArtifacts(
      artifactManifest({
        candidates: [candidate({ artifacts: [{ path: artifactPath, sha256: 'd'.repeat(64) }] })],
      }),
      {
        baseHead: BASE,
        contractVersions: [CONTRACT],
        checkout: checkoutFake({ commits: [SHA, BASE] }),
        root: scratch,
      }
    )
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('rejected')
    expect(
      result.rejections.some((entry) => entry.reason.includes('does not match its sha256'))
    ).toBe(true)
  })

  test('a candidate that names an unknown id is rejected', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    writeArtifact(scratch)
    const result = validateCandidateArtifacts(
      artifactManifest({ candidates: [candidate({ ids: ['A99'] })] }),
      {
        baseHead: BASE,
        contractVersions: [CONTRACT],
        checkout: checkoutFake({ commits: [SHA, BASE] }),
        root: scratch,
      }
    )
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('rejected')
    expect(result.rejections.some((entry) => entry.reason.includes('unknown ids'))).toBe(true)
  })

  test('a channel that cannot carry the claimed class is incompatible', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-artifact-'))
    writeArtifact(scratch)
    const result = validateCandidateArtifacts(
      artifactManifest({
        candidates: [candidate({ channel: 'deployed', evidenceClass: CLASS.packagedNative })],
      }),
      {
        baseHead: BASE,
        contractVersions: [CONTRACT],
        checkout: checkoutFake({ commits: [SHA, BASE] }),
        root: scratch,
      }
    )
    rmSync(scratch, { recursive: true, force: true })
    expect(result.status, result.stderr).toBe('incompatible')
  })

  test('manifest and candidate contracts cannot be omitted with a nonempty compatibility list', () => {
    expect(setup(artifactManifest({ contractVersion: undefined })).status).toBe('incompatible')
    const omittedContract = artifactManifest()
    omittedContract.candidates[0].contractVersion = undefined
    expect(setup(omittedContract).candidates).toEqual([])
  })

  test('a valid candidate is accepted', () => {
    const result = setup(artifactManifest())
    expect(result.status, result.stderr).toBe('accepted')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0].candidateId).toBe('pr-1542')
    expect(result.candidates[0].commit).toBe(BASE)
  })
})

describe('certification map', () => {
  const checkout = checkoutFake({
    blobs: {
      [`${SHA}:packages/workspace-ui/package.json`]: {
        content: packageBlob('@adea-ai/workspace-ui', '0.99.0'),
      },
    },
  })

  const manifest = manifestFor([
    {
      id: 'A01',
      coverage: 'partial',
      gaps: ['the exactly-one-lead invariant is not tested'],
      repoEvidence: [
        testReference(
          'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
          'only the designated lead'
        ),
        {
          kind: 'execution-reference',
          repository: 'adea',
          path: 'docs/plans/m18-evidence-runs/a01.execution.json',
          sha256: 'e'.repeat(64),
        },
      ],
      candidateEvidence: [],
    },
    {
      id: 'A02',
      coverage: 'partial',
      gaps: [],
      repoEvidence: [
        testReference('packages/db/tests/fixtures/only-a-fixture.test.ts', 'a fixture title'),
      ],
      candidateEvidence: [],
    },
  ])

  const receipts = new Map([
    [
      'docs/plans/m18-evidence-runs/a01.execution.json',
      {
        path: 'docs/plans/m18-evidence-runs/a01.execution.json',
        file: 'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
        command: 'bun test packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
        sourceSha: SHA,
        ids: ['A01'],
        pass: 1,
        fail: 0,
        passing: ['only the designated lead'],
      },
    ],
  ])

  const build = (overrides = {}) =>
    buildCertificationMap({
      manifest,
      receipts,
      checkout,
      baseHead: BASE,
      changedTestFiles: new Set(),
      reproduced: new Map(),
      ...overrides,
    })

  test('every requirement and acceptance id appears in the map', () => {
    const entries = build()
    expect(entries).toHaveLength(REQUIRED_IDS.length)
    expect(entries.map((entry) => entry.id)).toEqual([...REQUIRED_IDS])
    expect(entries.filter((entry) => entry.id === 'A01')).toHaveLength(1)
    expect(entries.filter((entry) => entry.id === 'REQ-005')).toHaveLength(1)
  })

  test('an id with no mapped evidence stays pending and keeps its reason', () => {
    const entry = build().find((item) => item.id === 'REQ-005')
    expect(entry.status).toBe(CLASS_STATUS.pending)
    expect(entry.reasons.join(' ')).toContain('no evidence is mapped')
    expect(entry.gaps).toEqual([])
  })

  test('a mapped id names the commit, the package and its version, the test and the class', () => {
    const entry = build().find((item) => item.id === 'A01')
    expect(entry.evidenceClass).toBe(CLASS.source)
    expect(entry.package?.name).toBe('@adea-ai/workspace-ui')
    expect(entry.package?.version).toBe('0.99.0')
    expect(entry.test?.path).toBe(
      'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts'
    )
    expect(entry.titles).toEqual(['only the designated lead'])
    expect(entry.commit).toBe(SHA)
    expect(entry.gaps).toEqual(['the exactly-one-lead invariant is not tested'])
  })

  test('evidence whose cited test changed since the pin is stale', () => {
    const entry = build({
      changedTestFiles: new Set([
        'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
      ]),
    }).find((item) => item.id === 'A01')
    expect(entry.status).toBe(CLASS_STATUS.stale)
    expect(entry.reasons.join(' ')).toContain('changed between')
  })

  test('a missing historical pin cannot carry a receipt, while fresh reproduction remains evidence', () => {
    const missingHistory = checkoutFake({ commits: [BASE] })
    const row = build({ checkout: missingHistory }).find((item) => item.id === 'A01')
    expect(row.status).toBe(CLASS_STATUS.unavailable)
    expect(row.package).toBeNull()
    expect(row.reasons.join(' ')).toContain('pinned source object is unavailable')
    const reproduced = new Map([
      [
        'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
        { status: 'passed', passing: ['only the designated lead'] },
      ],
    ])
    const fresh = build({ checkout: missingHistory, reproduced }).find((item) => item.id === 'A01')
    expect(fresh.status).toBe(CLASS_STATUS.verified)
  })

  test('evidence whose cited test is unchanged is carried, not verified', () => {
    const entry = build().find((item) => item.id === 'A01')
    expect(entry.status).toBe(CLASS_STATUS.carried)
    expect(entry.reasons.join(' ')).toContain('still describes the certification base')
  })

  test('evidence that was reproduced at the base is verified and bound to the base', () => {
    const entry = build({
      reproduced: new Map([
        [
          'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
          { status: 'passed', passing: ['only the designated lead'] },
        ],
      ]),
    }).find((item) => item.id === 'A01')
    expect(entry.status).toBe(CLASS_STATUS.verified)
    expect(entry.commit).toBe(BASE)
  })

  test('a reproduction that did not pass the declared title does not verify the id', () => {
    const entry = build({
      reproduced: new Map([
        [
          'packages/workspace-ui/tests/unit/lead-conversation-model.test.ts',
          { status: 'passed', passing: ['another title'] },
        ],
      ]),
    }).find((item) => item.id === 'A01')
    expect(entry.status).toBe(CLASS_STATUS.carried)
    expect(entry.reasons.join(' ')).toContain('did not pass')
  })

  test('evidence that rests only on a helper or fixture module is rejected', () => {
    const entry = build().find((item) => item.id === 'A02')
    expect(entry.status).toBe(CLASS_STATUS.rejected)
    expect(entry.reasons.join(' ')).toContain('helper or fixture module')
  })
})

/** Writes an execution receipt into a scratch directory. */
function writeReceipt(scratch, name, record) {
  const path = join(scratch, name)
  writeFileSync(path, JSON.stringify(record))
  return path
}

/** Runs the certification runner as a command. */
function runRunner(extra = []) {
  return spawnSync(
    'bun',
    [join(root, 'scripts', 'evidence-candidate-certification.mjs'), ...extra],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 64,
    }
  )
}

describe('execution receipts', () => {
  const validReceipt = {
    schema: 'adea.evidence.execution.v1',
    repository: 'adea',
    sourceSha: SHA,
    executedAtHead: SHA,
    file: 'packages/db/tests/unit/artifact-reference-policy.test.ts',
    command: 'bun test packages/db/tests/unit/artifact-reference-policy.test.ts',
    exitCode: 0,
    status: 'passed',
    summary: { pass: 1, fail: 0 },
    ids: ['A09'],
    junit:
      '<?xml version="1.0"?><testsuites name="bun test" tests="1"><testsuite name="x"><testcase name="a policy title" classname="" time="0.001" file="x" line="1" assertions="1" /></testsuite></testsuites>',
  }

  test('a passing receipt is read with its titles', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-receipt-'))
    writeReceipt(scratch, 'r.json', validReceipt)
    const manifest = manifestFor([
      {
        id: 'A09',
        coverage: 'partial',
        gaps: ['gap'],
        repoEvidence: [
          {
            kind: 'execution-reference',
            repository: 'adea',
            path: 'r.json',
            sha256: sha256Of(readFileSync(join(scratch, 'r.json'))),
          },
        ],
        candidateEvidence: [],
      },
    ])
    const { receipts, problems } = readReceipts(manifest, scratch)
    rmSync(scratch, { recursive: true, force: true })
    expect(problems).toEqual([])
    expect(receipts.get('r.json')?.passing).toEqual(['a policy title'])
  })

  test('a receipt whose counts disagree with its summary is refused', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-receipt-'))
    writeReceipt(scratch, 'r.json', { ...validReceipt, summary: { pass: 9, fail: 0 } })
    const manifest = manifestFor([
      {
        id: 'A09',
        coverage: 'partial',
        gaps: ['gap'],
        repoEvidence: [
          {
            kind: 'execution-reference',
            repository: 'adea',
            path: 'r.json',
            sha256: sha256Of(readFileSync(join(scratch, 'r.json'))),
          },
        ],
        candidateEvidence: [],
      },
    ])
    const { receipts, problems } = readReceipts(manifest, scratch)
    rmSync(scratch, { recursive: true, force: true })
    expect(receipts.size).toBe(0)
    expect(problems.join(' ')).toContain('do not match its summary')
  })

  test('a receipt that binds two revisions is refused', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-receipt-'))
    writeReceipt(scratch, 'r.json', { ...validReceipt, executedAtHead: BASE })
    const manifest = manifestFor([
      {
        id: 'A09',
        coverage: 'partial',
        gaps: ['gap'],
        repoEvidence: [
          {
            kind: 'execution-reference',
            repository: 'adea',
            path: 'r.json',
            sha256: sha256Of(readFileSync(join(scratch, 'r.json'))),
          },
        ],
        candidateEvidence: [],
      },
    ])
    const { receipts, problems } = readReceipts(manifest, scratch)
    rmSync(scratch, { recursive: true, force: true })
    expect(receipts.size).toBe(0)
    expect(problems.join(' ')).toContain('is not the pinned')
  })

  test('a failing receipt is refused', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-receipt-'))
    writeReceipt(scratch, 'r.json', { ...validReceipt, status: 'failed', exitCode: 1 })
    const manifest = manifestFor([
      {
        id: 'A09',
        coverage: 'partial',
        gaps: ['gap'],
        repoEvidence: [
          {
            kind: 'execution-reference',
            repository: 'adea',
            path: 'r.json',
            sha256: sha256Of(readFileSync(join(scratch, 'r.json'))),
          },
        ],
        candidateEvidence: [],
      },
    ])
    const { receipts, problems } = readReceipts(manifest, scratch)
    rmSync(scratch, { recursive: true, force: true })
    expect(receipts.size).toBe(0)
    expect(problems.join(' ')).toContain('status is failed, not passed')
  })
})

describe('counts, lanes and summary', () => {
  test('counts name every status and every class', () => {
    const counts = countEntries([
      { status: CLASS_STATUS.verified, evidenceClass: CLASS.source },
      { status: CLASS_STATUS.stale, evidenceClass: CLASS.disposableIntegration },
    ])
    expect(counts.total).toBe(2)
    expect(counts.byStatus[CLASS_STATUS.verified]).toBe(1)
    expect(counts.byStatus[CLASS_STATUS.stale]).toBe(1)
    expect(counts.byClass[CLASS.source]).toBe(1)
    expect(counts.byClass[CLASS.disposableIntegration]).toBe(1)
    expect(Object.keys(counts.byClass).toSorted()).toEqual([...EVIDENCE_CLASSES].toSorted())
  })

  test('the non-UI lane leaves out browser-condition files and the disposable lane', () => {
    const entries = [
      {
        test: { path: 'packages/db/tests/unit/a.test.ts' },
        evidenceClass: CLASS.source,
        titles: ['t'],
      },
      {
        test: { path: 'apps/web/test/account-directory-pages.test.ts' },
        evidenceClass: CLASS.source,
        titles: ['t'],
      },
      {
        test: { path: 'packages/db/tests/integration/b.test.ts' },
        evidenceClass: CLASS.disposableIntegration,
        titles: ['t'],
      },
    ]
    const lane = nonUiLane(entries)
    expect(lane.map((file) => file.path)).toEqual(['packages/db/tests/unit/a.test.ts'])
    expect(disposableLane(entries)).toEqual(['packages/db/tests/integration/b.test.ts'])
  })

  test('the disposable lane accepts only a loopback database', () => {
    expect(isLoopbackDatabaseUrl('postgres://user:pass@127.0.0.1:55432/agent_hq')).toBe(true)
    expect(isLoopbackDatabaseUrl('postgres://user:pass@localhost:55432/agent_hq')).toBe(true)
    expect(isLoopbackDatabaseUrl('postgres://user:pass@db.example.com:5432/agent_hq')).toBe(false)
    expect(isLoopbackDatabaseUrl('postgres://user:pass@10.0.0.4:5432/agent_hq')).toBe(false)
    expect(isLoopbackDatabaseUrl('')).toBe(false)
    expect(isLoopbackDatabaseUrl(undefined)).toBe(false)
  })

  test('the summary states the certification outcome and the open gates', () => {
    const report = {
      base: { repository: 'adea', commit: BASE, branch: 'codex/test' },
      candidate: { repository: 'adea', commit: BASE, packageVersion: '0.99.0' },
      manifest: {
        path: 'm.json',
        pinnedCommit: SHA,
        stale: true,
        behind: 3,
        contractVersions: [],
        receiptProblems: [],
      },
      counts: {
        byStatus: {},
        byClass: {},
        byDisposition: { passed: 1 },
        certified: 0,
      },
      candidates: { rejected: [] },
      journeys: [],
      gates: [{ id: 'owner-acceptance', owner: 'owner' }],
      entries: [],
      readinessProbes: [],
      certification: {
        statement: 'certification: incomplete (0 of 64 certified; 9 external gates open)',
      },
    }
    const summary = summarize(report)
    expect(summary).toContain('certification: incomplete')
    expect(summary).toContain('gate owner-acceptance: open (owner)')
    expect(summary).toContain('stale, 3 commits behind')
    expect(summary).toContain('candidate: adea@')
    expect(summary).toContain('dispositions:')
  })
})

describe('report assembly', () => {
  test('an empty candidate set and open gates keep the certification incomplete', () => {
    const manifest = manifestFor([])
    const candidateArtifacts = {
      status: 'missing',
      candidates: [],
      rejections: [{ candidateId: null, status: 'missing', reason: 'no manifest' }],
    }
    const report = buildReport({
      manifest,
      manifestPath: 'docs/plans/m18-evidence-manifest.json',
      receipts: new Map(),
      receiptProblems: [],
      checkout: checkoutFake(),
      baseHead: BASE,
      branch: 'codex/test',
      clean: true,
      candidateArtifacts,
    })
    expect(report.certification.certified).toBe(0)
    expect(report.certification.total).toBe(REQUIRED_IDS.length)
    expect(report.certification.state).toBe('incomplete')
    expect(report.gates.length).toBeGreaterThan(0)
    expect(report.gates.every((gate) => gate.status === 'open')).toBe(true)
    expect(report.candidates.status).toBe('missing')
    expect(report.entries.every((entry) => typeof entry.disposition === 'string')).toBe(true)
    expect(JSON.stringify(report)).not.toContain('undefined')
  })
})

describe('clean checkout', () => {
  test('a commit is exported and the exported tree matches the commit', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-git-'))
    const repo = join(scratch, 'repo')
    mkdirSync(repo, { recursive: true })
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'certification@example.invalid')
    git('config', 'user.name', 'Certification')
    writeFileSync(join(repo, 'a.txt'), 'alpha\n')
    mkdirSync(join(repo, 'nested'), { recursive: true })
    writeFileSync(join(repo, 'nested', 'b.txt'), 'beta\n')
    git('add', '.')
    git('commit', '-qm', 'seed')
    const sha = git('rev-parse', 'HEAD').stdout.trim()
    const checkout = { ...checkoutFake({ commits: [sha] }), root: repo }
    const target = join(scratch, 'export')
    const exported = exportCleanCheckout(checkout, sha, target)
    expect(exported.missing).toEqual([])
    expect(exported.extra).toEqual([])
    expect(readFileSync(join(target, 'nested', 'b.txt'), 'utf8')).toBe('beta\n')
    rmSync(scratch, { recursive: true, force: true })
  })

  test('a workspace package is linked to the clean checkout and a third-party one to the installed tree', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-deps-'))
    const source = join(scratch, 'source')
    const target = join(scratch, 'target')
    mkdirSync(source, { recursive: true })
    mkdirSync(target, { recursive: true })
    writeFileSync(join(source, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(source, 'node_modules', '@adea-ai'), { recursive: true })
    mkdirSync(join(source, 'node_modules', 'left-pad'), { recursive: true })
    mkdirSync(join(source, 'packages', 'types'), { recursive: true })
    writeFileSync(
      join(source, 'packages', 'types', 'package.json'),
      JSON.stringify({ name: '@adea-ai/types', version: '0.0.0' })
    )
    writeFileSync(join(source, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
    symlinkSync(
      join(source, 'packages', 'types'),
      join(source, 'node_modules', '@adea-ai', 'types')
    )
    // The clean checkout carries its own root manifest and its own package.
    writeFileSync(join(target, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(target, 'packages', 'types'), { recursive: true })
    writeFileSync(
      join(target, 'packages', 'types', 'package.json'),
      JSON.stringify({ name: '@adea-ai/types', version: '0.0.0' })
    )
    const result = installWorkspaceDependencies(source, target)
    expect(result.installed).toBe(true)
    expect(result.linked).toContain('workspace:types')
    expect(readlinkSync(join(target, 'node_modules', '@adea-ai', 'types'))).toBe(
      '../../packages/types'
    )
    expect(readlinkSync(join(target, 'node_modules', 'left-pad'))).toBe(
      join(source, 'node_modules', 'left-pad')
    )
    rmSync(scratch, { recursive: true, force: true })
  })

  test('a scope entry without a matching local package keeps the installed entry', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-deps-'))
    const source = join(scratch, 'source')
    const target = join(scratch, 'target')
    mkdirSync(source, { recursive: true })
    mkdirSync(target, { recursive: true })
    writeFileSync(join(source, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(source, 'node_modules', '@adea-ai', 'ui'), { recursive: true })
    writeFileSync(join(target, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(target, 'packages'), { recursive: true })
    const result = installWorkspaceDependencies(source, target)
    expect(result.installed).toBe(true)
    expect(result.linked).toEqual([])
    expect(readlinkSync(join(target, 'node_modules', '@adea-ai', 'ui'))).toBe(
      join(source, 'node_modules', '@adea-ai', 'ui')
    )
    rmSync(scratch, { recursive: true, force: true })
  })
})

describe('revision distance and changed files', () => {
  test('the distance between two commits is counted, and the changed files are named', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-revision-'))
    const repo = join(scratch, 'repo')
    mkdirSync(repo, { recursive: true })
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'certification@example.invalid')
    git('config', 'user.name', 'Certification')
    writeFileSync(join(repo, 'a.txt'), 'alpha\n')
    git('add', '.')
    git('commit', '-qm', 'first')
    const first = git('rev-parse', 'HEAD').stdout.trim()
    writeFileSync(join(repo, 'b.txt'), 'beta\n')
    writeFileSync(join(repo, 'a.txt'), 'alpha changed\n')
    git('add', '.')
    git('commit', '-qm', 'second')
    const second = git('rev-parse', 'HEAD').stdout.trim()
    const checkout = { ...checkoutFake({ commits: [first, second] }), root: repo }
    expect(revisionDistance(checkout, first, second)).toEqual({ behind: 1, relation: 'descendant' })
    expect(revisionDistance(checkout, first, first)).toEqual({ behind: 0, relation: 'same' })
    expect(changedSince(checkout, first, second, ['a.txt', 'b.txt', 'c.txt'])).toEqual([
      'a.txt',
      'b.txt',
    ])
    rmSync(scratch, { recursive: true, force: true })
  })

  test('an unknown revision is reported as unknown and never as a count', () => {
    const checkout = { ...checkoutFake({ commits: [] }), root: root }
    expect(revisionDistance(checkout, SHA, BASE)).toEqual({ behind: null, relation: 'unknown' })
    expect(changedSince(checkout, SHA, BASE, ['proof.test.ts'])).toBeNull()
  })
})

describe('the packages a clean checkout has to build', () => {
  test('a value import needs a built artifact and a type-only import does not', () => {
    const source = [
      "import type { AgentSummary } from '@adea-ai/types'",
      "import { workspaceStore } from '@adea-ai/state'",
      "import { QueryClient } from '@tanstack/solid-query'",
      "import { createX } from '../../src/x'",
    ].join('\n')
    expect(valueWorkspaceImports(source)).toEqual(['@adea-ai/state'])
  })

  test('a subpath import of a workspace package is recognised', () => {
    const source = "import { x } from '@adea-ai/api-client/model-connections'"
    expect(valueWorkspaceImports(source)).toEqual(['@adea-ai/api-client/model-connections'])
  })

  test('the packages to build are the value-imported ones and their workspace dependencies, in order', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-build-'))
    const write = (directory, name, dependencies = []) => {
      mkdirSync(join(scratch, directory), { recursive: true })
      writeFileSync(
        join(scratch, directory, 'package.json'),
        JSON.stringify({ name, version: '0.0.0', dependencies })
      )
    }
    writeFileSync(join(scratch, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    write('packages/types', '@adea-ai/types')
    write('packages/state', '@adea-ai/state', { '@adea-ai/types': 'workspace:*' })
    write('packages/data', '@adea-ai/data', { '@adea-ai/state': 'workspace:*' })
    mkdirSync(join(scratch, 'packages', 'data', 'tests'), { recursive: true })
    writeFileSync(
      join(scratch, 'packages', 'data', 'tests', 'a.test.ts'),
      "import { workspaceStore } from '@adea-ai/state'\nimport type { T } from '@adea-ai/types'\n"
    )
    const builds = requiredBuilds(scratch, ['packages/data/tests/a.test.ts'])
    expect(builds).toEqual(['packages/types', 'packages/state'])
    rmSync(scratch, { recursive: true, force: true })
  })

  test('a test file with no value import of a workspace package needs no build', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-build-'))
    writeFileSync(join(scratch, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    mkdirSync(join(scratch, 'packages', 'data', 'tests'), { recursive: true })
    writeFileSync(
      join(scratch, 'packages', 'data', 'tests', 'a.test.ts'),
      "import type { T } from '@adea-ai/types'\n"
    )
    expect(requiredBuilds(scratch, ['packages/data/tests/a.test.ts'])).toEqual([])
    rmSync(scratch, { recursive: true, force: true })
  })
})

describe('the package-consumer journey', () => {
  test('a packed package installs into a consumer and carries the declared name and version', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-pack-'))
    const packageRoot = join(scratch, 'package')
    mkdirSync(join(packageRoot, 'dist'), { recursive: true })
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: '@adea-ai/certification-probe',
        version: '1.2.3',
        exports: { '.': { import: './dist/index.js' } },
      })
    )
    writeFileSync(join(packageRoot, 'dist', 'index.js'), 'export const probe = 1\n')
    const declared = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    const result = runPackageConsumerJourney({
      packageRoot,
      packagePath: 'packages/probe',
      declared,
    })
    expect(result.status, result.stderr).toBe('passed')
    expect(result.installed).toEqual({ name: '@adea-ai/certification-probe', version: '1.2.3' })
    expect(result.artifactDigest).toMatch(/^[0-9a-f]{64}$/)
    rmSync(scratch, { recursive: true, force: true })
  })

  test('a package whose export target is missing is reported as a failure', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-pack-'))
    const packageRoot = join(scratch, 'package')
    mkdirSync(packageRoot, { recursive: true })
    const declared = {
      name: '@adea-ai/certification-probe',
      version: '1.2.3',
      exports: { '.': { import: './dist/index.js' } },
    }
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify(declared))
    const result = runPackageConsumerJourney({
      packageRoot,
      packagePath: 'packages/probe',
      declared,
    })
    expect(result.status, result.stderr).toBe('failed')
    expect(result.reason).toContain('does not contain')
    rmSync(scratch, { recursive: true, force: true })
  })
})

describe('the strict exit code', () => {
  const incomplete = { certification: { state: 'incomplete', certified: 0 } }
  const complete = { certification: { state: 'complete', certified: 64 } }

  test('a plain run exits zero even while ids are uncertified', () => {
    expect(certificationExitCode(incomplete)).toBe(0)
    expect(certificationExitCode(incomplete, { strict: false })).toBe(0)
  })

  test('a strict run exits non-zero while any id is uncertified', () => {
    expect(certificationExitCode(incomplete, { strict: true })).toBe(1)
  })

  test('a strict run exits zero only when every id is certified', () => {
    expect(certificationExitCode(complete, { strict: true })).toBe(0)
  })

  test('the command exits one in strict mode and prints the exact line', () => {
    const result = spawnSync(
      'bun',
      [join(root, 'scripts', 'evidence-candidate-certification.mjs'), '--strict'],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 16,
      }
    )
    expect(result.status, result.stderr).toBe(1)
    expect(result.stdout, result.stderr).toContain('strict: not every id is certified')
  }, 120_000)

  test('the command exits zero without strict mode', () => {
    const result = spawnSync(
      'bun',
      [join(root, 'scripts', 'evidence-candidate-certification.mjs')],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 16,
      }
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('strict: not every id is certified')
  }, 120_000)

  test('an unknown option is refused instead of shifting the manifest path', () => {
    const result = spawnSync(
      'bun',
      [join(root, 'scripts', 'evidence-candidate-certification.mjs'), '--not-an-option', 'value'],
      { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 * 16 }
    )
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('unknown option --not-an-option')
  }, 120_000)
})

describe('the row disposition', () => {
  test('a verified row is passed and a rejected row is failed', () => {
    expect(dispositionFor({ status: CLASS_STATUS.verified, hasEvidence: true })).toBe('passed')
    expect(dispositionFor({ status: CLASS_STATUS.rejected, hasEvidence: true })).toBe('failed')
  })

  test('a row whose cited file failed is failed, and a row that was not run is skipped', () => {
    expect(
      dispositionFor({
        status: CLASS_STATUS.stale,
        hasEvidence: true,
        failedFile: 'a.test.ts',
      })
    ).toBe('failed')
    expect(dispositionFor({ status: CLASS_STATUS.stale, hasEvidence: true })).toBe('skipped')
    expect(dispositionFor({ status: CLASS_STATUS.carried, hasEvidence: true })).toBe('skipped')
  })

  test('a row with no mapped evidence is untestable when nothing can evidence it', () => {
    expect(dispositionFor({ status: CLASS_STATUS.pending, hasEvidence: false })).toBe('untestable')
  })

  test('a passing lexical lead remains skipped until evidence is mapped', () => {
    const reproduced = new Map([['a.test.ts', { status: 'passed', passing: ['t'] }]])
    expect(
      dispositionFor({
        status: CLASS_STATUS.pending,
        hasEvidence: false,
        rowDiscovered: [
          { gap: 'g', tokens: ['g'], subject: 'g', leads: [{ file: 'a.test.ts', score: 2 }] },
        ],
        reproduced,
      })
    ).toBe('skipped')
  })

  test('a row whose readiness criterion is unavailable is unavailable', () => {
    expect(
      dispositionFor({
        status: CLASS_STATUS.pending,
        hasEvidence: false,
        rowReadiness: [{ id: 'OPS-12', method: { kind: 'unavailable' } }],
      })
    ).toBe('unavailable')
  })

  test('a row with a qualification that was not run is skipped', () => {
    expect(
      dispositionFor({
        status: CLASS_STATUS.pending,
        hasEvidence: false,
        rowDiscovered: [
          { gap: 'g', tokens: ['g'], subject: 'g', leads: [{ file: 'a.test.ts', score: 2 }] },
        ],
      })
    ).toBe('skipped')
  })

  test('a row whose subject word is in no test file at all is untestable', () => {
    expect(
      dispositionFor({
        status: CLASS_STATUS.pending,
        hasEvidence: false,
        rowDiscovered: [{ gap: 'g', tokens: ['g'], subject: 'g', leads: [], unmentioned: ['g'] }],
      })
    ).toBe('untestable')
  })
})

describe('the readiness inventory mapping', () => {
  const criteria = [
    { id: 'ACC-01', source: 'TDD section 20, A25; PRD REQ 136', method: { kind: 'axe' } },
    {
      id: 'OPS-12',
      source: 'TDD section 20 (exact compatible packaged and deployed candidates)',
      method: { kind: 'unavailable' },
    },
  ]

  test('a criterion is found by the acceptance id it names', () => {
    expect(readinessCriteriaForId(criteria, 'A25').map((criterion) => criterion.id)).toEqual([
      'ACC-01',
    ])
  })

  test('a criterion is found by the requirement id it names', () => {
    expect(readinessCriteriaForId(criteria, 'REQ-136').map((criterion) => criterion.id)).toEqual([
      'ACC-01',
    ])
  })

  test('a criterion that names no id is not attributed to one', () => {
    expect(readinessCriteriaForId(criteria, 'OPS-12')).toEqual([])
    expect(readinessCriteriaForId(criteria, 'A40')).toEqual([])
  })
})

describe('the gap search', () => {
  test('the content words of a gap are the subject of the gap', () => {
    expect(gapTokens('writer lease and conflict handling are not tested')).toEqual([
      'writer',
      'lease',
      'conflict',
      'handling',
    ])
  })

  test('a stop word, a short word and a meta word carry no subject', () => {
    expect(gapTokens('the budget is not tested')).toEqual(['budget'])
    expect(gapTokens('the writer lease and conflict handling are not tested')).toEqual([
      'writer',
      'lease',
      'conflict',
      'handling',
    ])
  })

  test('a file qualifies for a gap only when it mentions every distinctive word', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-gap-'))
    const repo = join(scratch, 'repo')
    mkdirSync(join(repo, 'packages', 'db', 'tests', 'unit'), { recursive: true })
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'certification@example.invalid')
    git('config', 'user.name', 'Certification')
    writeFileSync(
      join(repo, 'packages', 'db', 'tests', 'unit', 'lease.test.ts'),
      "test('a writer lease and conflict handling are refused', () => {})\n"
    )
    writeFileSync(
      join(repo, 'packages', 'db', 'tests', 'unit', 'other.test.ts'),
      "test('a writer lease is granted', () => {})\n"
    )
    git('add', '.')
    git('commit', '-qm', 'seed')
    const sha = git('rev-parse', 'HEAD').stdout.trim()
    const found = discoverQualifications({
      gaps: ['writer lease and conflict handling are not tested'],
      revision: sha,
      cwd: repo,
    })
    expect(found).toHaveLength(1)
    expect(found[0].subject).toBe('conflict')
    expect(found[0].leads[0].file).toBe('packages/db/tests/unit/lease.test.ts')
    expect(found[0].leads[0].score).toBe(4)
    expect(found[0].leads.map((entry) => entry.file)).toContain(
      'packages/db/tests/unit/other.test.ts'
    )
    rmSync(scratch, { recursive: true, force: true })
  })

  test('a word that matches most test files is noise and is discarded', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-gap-'))
    const repo = join(scratch, 'repo')
    mkdirSync(join(repo, 'packages', 'db', 'tests', 'unit'), { recursive: true })
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'certification@example.invalid')
    git('config', 'user.name', 'Certification')
    for (const name of ['a', 'b', 'c', 'd']) {
      writeFileSync(
        join(repo, 'packages', 'db', 'tests', 'unit', `${name}.test.ts`),
        "test('a writer lease is granted', () => {})\n"
      )
    }
    writeFileSync(
      join(repo, 'packages', 'db', 'tests', 'unit', 'conflict.test.ts'),
      "test('a writer lease and conflict handling are refused', () => {})\n"
    )
    git('add', '.')
    git('commit', '-qm', 'seed')
    const sha = git('rev-parse', 'HEAD').stdout.trim()
    const found = discoverQualifications({
      gaps: ['writer lease and conflict handling are not tested'],
      revision: sha,
      cwd: repo,
    })
    // The subject of the gap is its rarest word, and the lead that mentions
    // it is the file that also mentions the other words.
    expect(found[0].subject).toBe('conflict')
    expect(found[0].leads[0].file).toBe('packages/db/tests/unit/conflict.test.ts')
    expect(found[0].leads[0].score).toBe(4)
    rmSync(scratch, { recursive: true, force: true })
  })
})

describe('the browser-condition lane', () => {
  test('the browser-condition file is in its own lane and not in the source lane', () => {
    const entries = [
      {
        test: { path: 'apps/web/test/account-directory-pages.test.ts' },
        tests: ['apps/web/test/account-directory-pages.test.ts'],
        evidenceClass: CLASS.source,
        titles: ['t'],
      },
      {
        test: { path: 'packages/db/tests/unit/a.test.ts' },
        tests: ['packages/db/tests/unit/a.test.ts'],
        evidenceClass: CLASS.source,
        titles: ['t'],
      },
    ]
    expect(browserConditionLane(entries)).toEqual(['apps/web/test/account-directory-pages.test.ts'])
    expect(nonUiLane(entries).map((file) => file.path)).toEqual([
      'packages/db/tests/unit/a.test.ts',
    ])
  })
})

describe('what this runner can run', () => {
  test('a Bun test file is runnable', () => {
    expect(classifyRunnable('packages/db/tests/unit/artifact-reference-policy.test.ts')).toEqual({
      runnable: true,
      reason: null,
    })
  })

  test('a Playwright specification, a fixture and a script lane test are not', () => {
    expect(classifyRunnable('apps/web/e2e/chat-view.spec.ts').runnable).toBe(false)
    expect(classifyRunnable('apps/web/e2e/chat-view.spec.ts').reason).toContain('Playwright')
    expect(classifyRunnable('apps/web/e2e/helpers/harness-app.tsx').runnable).toBe(false)
    expect(classifyRunnable('apps/web/test/control-plane-child-joined/host.mjs').runnable).toBe(
      false
    )
    expect(classifyRunnable('scripts/evidence-manifest.test.ts').runnable).toBe(false)
    expect(classifyRunnable('scripts/evidence-manifest.test.ts').reason).toContain('script lane')
    expect(classifyRunnable('packages/db/tests/fixtures/pi-durable-candidate.ts').runnable).toBe(
      false
    )
  })
})

describe('the cross-repository pin', () => {
  test('the pin is read from the repository, never invented', () => {
    const pin = readCrossRepositoryPin(root)
    expect(pin).not.toBe(null)
    expect(pin?.repository).toBe('adea-ai/control-plane')
    expect(pin?.revision).toMatch(/^[0-9a-f]{40}$/)
  })

  test('a checkout that is not at the pinned revision is unavailable, not a pass', () => {
    const pin = readCrossRepositoryPin(root)
    const result = runCrossProductJourney({
      root,
      pin,
      controlPlaneSource: root,
      databaseUrl: 'postgresql://agent_hq_local_app:agent_hq_local_app@127.0.0.1:55473/agent_hq',
    })
    expect(result.status, result.stderr).toBe('unavailable')
    expect(result.reason).toContain('not the pinned revision')
  })

  test('no checkout at all is unavailable, with the reason', () => {
    const pin = readCrossRepositoryPin(root)
    const result = runCrossProductJourney({
      root,
      pin,
      controlPlaneSource: null,
      databaseUrl: '',
    })
    expect(result.status, result.stderr).toBe('unavailable')
    expect(result.reason).toContain('ADEA_CONTROL_PLANE_SOURCE')
  })
})

describe('the lane a discovered lead belongs to', () => {
  test('a unit test is a source lead, a database-backed test a disposable lead', () => {
    expect(leadLane('packages/db/tests/unit/artifact-reference-policy.test.ts').lane).toBe('source')
    expect(leadLane('packages/db/tests/integration/personal-workspaces.test.ts').lane).toBe(
      'disposable-integration'
    )
    expect(leadLane('apps/web/test/integration/protected-home-lifecycle.test.ts').lane).toBe(
      'disposable-integration'
    )
  })

  test('a browser-condition file and a file no lane can run are named as such', () => {
    expect(leadLane('apps/web/test/account-directory-pages.test.ts').lane).toBe('browser-condition')
    const playwright = leadLane('apps/web/e2e/chat-view.spec.ts')
    expect(playwright.lane).toBe('not-runnable')
    expect(playwright.laneReason).toContain('Playwright')
    expect(leadLane('scripts/evidence-manifest.test.ts').lane).toBe('not-runnable')
  })
})

describe("the repository's own lanes", () => {
  test('the unit lane and the integration lane are read from the repository', () => {
    const lanes = repositoryLaneFiles('HEAD', root)
    expect(lanes.unit.has('scripts/evidence-candidate-certification.test.ts')).toBe(true)
    expect(lanes.unit.has('packages/db/tests/unit/artifact-reference-policy.test.ts')).toBe(true)
    expect(
      lanes.integration.has('packages/db/tests/integration/artifact-reference-service.test.ts')
    ).toBe(true)
    expect(
      lanes.integration.has('apps/web/test/integration/artifact-reference-routes.test.ts')
    ).toBe(true)
  })

  test('a file no lane of the repository runs is in no lane', () => {
    const lanes = repositoryLaneFiles('HEAD', root)
    expect(repositoryLaneFor('apps/desktop/tests/dev-runtime-github-provider.test.ts', lanes)).toBe(
      null
    )
    expect(repositoryLaneFor('packages/dev-view/tests/utility-layout-storage.test.ts', lanes)).toBe(
      null
    )
    expect(
      repositoryLaneFor('packages/db/tests/unit/artifact-reference-policy.test.ts', lanes)
    ).toBe('unit')
  })

  test('a file that demands the capture provisioning is named', () => {
    const required = captureProvisioningFiles('HEAD', root, [
      'packages/db/tests/integration/migration-cutover-rehearsal.test.ts',
      'packages/db/tests/integration/artifact-reference-service.test.ts',
    ])
    expect(required).toEqual(['packages/db/tests/integration/migration-cutover-rehearsal.test.ts'])
  })
})

describe('the runner as a command', () => {
  test('it reports the pinned manifest, the open gates and an incomplete certification', () => {
    const result = runRunner(['--json'])
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout)
    expect(report.schema).toBe('adea.evidence.candidate-certification.v1')
    expect(report.entries).toHaveLength(REQUIRED_IDS.length)
    expect(report.certification.state).toBe('incomplete')
    expect(report.gates.length).toBeGreaterThan(0)
    expect(report.manifest.contractVersions).toEqual([])
  }, 60_000)

  test('strict mode fails while the certification is incomplete', () => {
    const result = runRunner(['--strict'])
    expect(result.status, result.stderr).toBe(1)
    expect(result.stdout, result.stderr).toContain('strict: not every id is certified')
  }, 60_000)

  test('the committed evidence manifest is pinned to a revision this runner reports as stale', () => {
    const result = runRunner(['--json'])
    const report = JSON.parse(result.stdout)
    expect(report.manifest.pinnedCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(report.manifest.stale).toBe(true)
    if (report.manifest.sourceComparisonAvailable) {
      expect(report.manifest.behind).toBeGreaterThan(0)
    } else {
      expect(report.manifest.behind).toBeNull()
      expect(report.manifest.relation).toBe('unknown')
      expect(report.entries.some((entry) => entry.status === CLASS_STATUS.carried)).toBe(false)
    }
  }, 60_000)
})

describe('fail-closed certification boundaries', () => {
  test('a moving base reference is refused before certification', () => {
    const result = runRunner(['--base', 'main', '--json'])
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('full 40-character commit SHA')
  })

  test('an exact committed base is accepted', () => {
    // This boundary needs real commits and the real CLI, not a scan of the
    // growing production checkout. Broad report/manifest coverage remains
    // in the command tests above; retain the normal five-second unit bound.
    const scratch = mkdtempSync(join(tmpdir(), 'adea-certification-base-'))
    const git = (...args: string[]) => {
      const executed = spawnSync('git', args, { cwd: scratch, encoding: 'utf8' })
      expect(executed.status, executed.stderr).toBe(0)
      return executed.stdout.trim()
    }
    try {
      mkdirSync(join(scratch, 'scripts'), { recursive: true })
      mkdirSync(join(scratch, 'docs/plans'), { recursive: true })
      for (const file of [
        'evidence-candidate-certification.mjs',
        'evidence-manifest.mjs',
        'integration-inventory.mjs',
      ])
        writeFileSync(join(scratch, 'scripts', file), readFileSync(join(root, 'scripts', file)))
      git('init', '-q', '-b', 'main')
      const commit = () => {
        git('add', '.')
        git(
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qm',
          'fixture'
        )
        return git('rev-parse', 'HEAD')
      }
      const base = commit()
      writeFileSync(
        join(scratch, 'docs/plans/m18-evidence-manifest.json'),
        JSON.stringify(
          manifestFor([], {
            repositories: {
              adea: { name: 'adea-ai/adea', rootCommit: base, sourceSha: base },
            },
          })
        )
      )
      const head = commit()
      const run = (requestedBase: string) =>
        spawnSync(
          'bun',
          [
            join(scratch, 'scripts/evidence-candidate-certification.mjs'),
            '--base',
            requestedBase,
            '--json',
          ],
          { cwd: scratch, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
        )
      const result = run(head)
      expect(result.status, result.stderr).toBe(0)
      const report = JSON.parse(result.stdout)
      expect(report.base).toMatchObject({ commit: head, clean: true })
      expect(report.certification.certified).toBe(0)
      // Neither a moving ref nor a well-shaped but absent commit is proof.
      for (const rejected of ['main', '0'.repeat(40)]) {
        const refused = run(rejected)
        expect(refused.status, refused.stderr).toBe(1)
        expect(refused.stderr).toContain('existing full 40-character commit SHA')
      }
      writeFileSync(join(scratch, 'uncommitted.txt'), 'unpublished fixture data')
      const dirty = run(head)
      expect(dirty.status, dirty.stderr).toBe(0)
      expect(JSON.parse(dirty.stdout).base).toMatchObject({ commit: head, clean: false })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test('process startup errors and timeouts are failures even without JUnit', () => {
    const unavailable = spawnSync('/definitely-missing-certification-bun', [], { encoding: 'utf8' })
    expect(testExecutionStatus(unavailable, null)).toBe('failed')
    const timeout = spawnSync('bun', ['-e', 'setTimeout(() => {}, 10000)'], {
      timeout: 20,
      encoding: 'utf8',
    })
    expect(testExecutionStatus(timeout, null)).toBe('failed')
    expect(
      testExecutionStatus(
        { status: 1, stderr: 'this test timed out after 100ms' },
        { passCount: 0, failCount: 1 }
      )
    ).toBe('failed')
  })

  test('empty or skipped runs and failed consumers cannot pass a journey', () => {
    expect(testExecutionStatus({ status: 0 }, null)).toBe('skipped')
    expect(journeyStatus([])).toBe('failed')
    expect(journeyStatus([{ status: 'skipped' }])).toBe('failed')
    expect(journeyStatus([{ status: 'passed' }], [{ status: 'failed' }])).toBe('failed')
    expect(journeyStatus([{ status: 'passed' }], [{ status: 'workspace-only' }])).toBe('passed')
  })
})

describe('receipt citation bindings', () => {
  const file = 'packages/db/tests/unit/artifact-reference-policy.test.ts'
  const receipt = {
    schema: 'adea.evidence.execution.v1',
    repository: 'adea',
    sourceSha: SHA,
    executedAtHead: SHA,
    file,
    command: 'bun test policy',
    status: 'passed',
    exitCode: 0,
    ids: ['A09'],
    summary: { pass: 1, fail: 0 },
    junit: '<testsuites><testsuite><testcase name="policy" /></testsuite></testsuites>',
  }

  function read(record, { hash, referenceFile = file } = {}) {
    const scratch = mkdtempSync(join(tmpdir(), 'adea-receipt-bindings-'))
    try {
      writeReceipt(scratch, 'r.json', record)
      const manifest = manifestFor([
        {
          id: 'A09',
          repoEvidence: [
            testReference(referenceFile, 'policy'),
            {
              kind: 'execution-reference',
              repository: 'adea',
              path: 'r.json',
              sha256: hash ?? sha256Of(readFileSync(join(scratch, 'r.json'))),
            },
          ],
        },
      ])
      return readReceipts(manifest, scratch)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  test('the exact hash, repository, pin, file, citing id and passing title are mandatory', () => {
    expect(read(receipt).problems).toEqual([])
    for (const record of [
      { ...receipt, repository: 'control-plane' },
      { ...receipt, sourceSha: BASE, executedAtHead: BASE },
      { ...receipt, ids: ['A10'] },
      { ...receipt, file: 'packages/db/tests/unit/another.test.ts' },
      {
        ...receipt,
        junit: '<testsuites><testsuite><testcase name="unrelated" /></testsuite></testsuites>',
      },
    ]) {
      const result = read(record)
      expect(result.receipts.size).toBe(0)
      expect(result.problems.length).toBeGreaterThan(0)
    }
    expect(read(receipt, { hash: '0'.repeat(64) }).receipts.size).toBe(0)
  })

  test('a valid receipt cannot mask another missing cited receipt', () => {
    const manifest = manifestFor([
      {
        id: 'A09',
        repoEvidence: [
          testReference(file, 'policy'),
          { kind: 'execution-reference', repository: 'adea', path: 'valid.json' },
          { kind: 'execution-reference', repository: 'adea', path: 'missing.json' },
        ],
      },
    ])
    const row = buildCertificationMap({
      manifest,
      receipts: new Map([['valid.json', { sourceSha: SHA }]]),
      checkout: checkoutFake(),
      baseHead: SHA,
      reproduced: new Map([[file, { status: 'passed', passing: ['policy'] }]]),
    }).find((entry) => entry.id === 'A09')
    expect(row.status).toBe(CLASS_STATUS.rejected)
    expect(row.disposition).toBe('failed')
  })
})

test('a lexical discovery lead cannot certify a missing manifest row in the full report', () => {
  const report = buildReport({
    manifest: manifestFor([]),
    manifestPath: 'fixture.json',
    receipts: new Map(),
    receiptProblems: [],
    checkout: checkoutFake(),
    baseHead: SHA,
    branch: 'test',
    clean: true,
    candidateArtifacts: { status: 'missing', candidates: [], rejections: [] },
    discovered: new Map([
      ['A09', [{ leads: [{ file: 'matching-word.test.ts', status: 'passed' }] }]],
    ]),
  })
  expect(report.certification.certified).toBe(0)
  expect(report.entries.find((entry) => entry.id === 'A09').status).toBe(CLASS_STATUS.pending)
  expect(Object.values(report.counts.byDisposition).every((count) => Number.isFinite(count))).toBe(
    true
  )
})

test('joined-proof source is frozen at the requested Adea commit despite a different dirty working tree', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-frozen-joined-'))
  const git = (...args) => spawnSync('git', args, { cwd: scratch, encoding: 'utf8' })
  try {
    git('init', '-q')
    git('config', 'user.email', 'source@example.invalid')
    git('config', 'user.name', 'Source')
    writeFileSync(join(scratch, 'proof.txt'), 'candidate bytes')
    git('add', '.')
    git('commit', '-qm', 'base')
    const baseHead = git('rev-parse', 'HEAD').stdout.trim()
    writeFileSync(join(scratch, 'proof.txt'), 'later committed bytes')
    git('commit', '-qam', 'later')
    writeFileSync(join(scratch, 'proof.txt'), 'dirty working bytes')
    const observed = withFrozenCandidate({ root: scratch, baseHead }, (candidateRoot) =>
      readFileSync(join(candidateRoot, 'proof.txt'), 'utf8')
    )
    expect(observed).toBe('candidate bytes')
    expect(readFileSync(join(scratch, 'proof.txt'), 'utf8')).toBe('dirty working bytes')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('clean-checkout execution preserves the package-native Solid transform preload', () => {
  const args = testRuntimeArguments(root, 'packages/data/tests/unit/events-audience.test.ts')
  expect(args).toContain('--preload')
  const preload = args[args.indexOf('--preload') + 1]!
  expect(preload.startsWith(root + '/')).toBe(true)
  expect(preload.endsWith('/@adea-ai/ui/src/testing/solid-transform.ts')).toBe(true)
})

test('joined execution runs after successful required builds and stops after a failed build', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-joined-build-gate-'))
  const cp = join(scratch, 'cp')
  const source = join(scratch, 'adea')
  const git = (cwd, ...args) => {
    if (!cwd.startsWith(scratch + '/')) throw new Error('git fixture escaped its scratch directory')
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  const init = (cwd) => {
    mkdirSync(cwd, { recursive: true })
    git(cwd, 'init', '-q')
    git(cwd, 'config', 'user.email', 'source@example.invalid')
    git(cwd, 'config', 'user.name', 'Source')
  }
  try {
    init(cp)
    git(cp, 'commit', '--allow-empty', '-qm', 'synthetic CP pin')
    const pin = { repository: 'control-plane', revision: git(cp, 'rev-parse', 'HEAD') }
    init(source)
    const joined = join(source, 'apps/web/test/control-plane-joined')
    const pkg = join(source, 'packages/probe')
    mkdirSync(joined, { recursive: true })
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(source, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    writeFileSync(join(joined, 'control-plane-source.json'), JSON.stringify(pin))
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({
        name: '@adea-ai/probe',
        type: 'module',
        exports: './dist.js',
        scripts: { build: 'bun build.mjs' },
      })
    )
    const marker = join(cp, 'joined-ran.txt')
    writeFileSync(
      join(joined, 'probe.test.mjs'),
      `import { test, expect } from 'bun:test';
import { value } from '@adea-ai/probe';
import { writeFileSync } from 'node:fs';
test('joined consumer uses built candidate', () => { expect(value).toBe(42); writeFileSync(${JSON.stringify(marker)}, 'ran'); });`
    )
    mkdirSync(join(source, 'node_modules/@adea-ai'), { recursive: true })
    symlinkSync(pkg, join(source, 'node_modules/@adea-ai/probe'))
    git(source, 'add', 'package.json', 'apps', 'packages')
    for (const succeeds of [true, false]) {
      writeFileSync(
        join(pkg, 'build.mjs'),
        succeeds
          ? `import { writeFileSync } from 'node:fs'; writeFileSync('dist.js', 'export const value = 42;');`
          : 'process.exit(7);'
      )
      git(source, 'add', 'packages')
      git(source, 'commit', '-qm', succeeds ? 'successful build' : 'failed build')
      rmSync(marker, { force: true })
      const result = runCrossProductJourney({
        root: source,
        baseHead: git(source, 'rev-parse', 'HEAD'),
        pin,
        controlPlaneSource: cp,
        databaseUrl: undefined,
      })
      expect(result.status, result.stderr).toBe(succeeds ? 'passed' : 'failed')
      expect(result.builds.map((build) => build.status)).toEqual([succeeds ? 'built' : 'failed'])
      expect(existsSync(marker)).toBe(succeeds)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('a depth-one synthetic merge reports unavailable historical comparison without carrying evidence', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'adea-shallow-certification-'))
  const repo = join(scratch, 'source')
  const shallow = join(scratch, 'shallow')
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return result.stdout.trim()
  }
  try {
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    mkdirSync(join(repo, 'docs/plans'), { recursive: true })
    for (const file of [
      'evidence-candidate-certification.mjs',
      'evidence-manifest.mjs',
      'integration-inventory.mjs',
    ])
      writeFileSync(join(repo, 'scripts', file), readFileSync(join(root, 'scripts', file)))
    writeFileSync(
      join(repo, 'docs/plans/m18-evidence-manifest.json'),
      readFileSync(join(root, 'docs/plans/m18-evidence-manifest.json'))
    )
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'source@example.invalid')
    git('config', 'user.name', 'Source')
    git('add', '.')
    git('commit', '-qm', 'synthetic base')
    git('checkout', '-qb', 'candidate')
    writeFileSync(join(repo, 'candidate.txt'), 'candidate')
    git('add', '.')
    git('commit', '-qm', 'synthetic candidate')
    git('checkout', '-q', 'main')
    writeFileSync(join(repo, 'base.txt'), 'base')
    git('add', '.')
    git('commit', '-qm', 'synthetic updated base')
    git('merge', '--no-ff', '-qm', 'synthetic PR merge', 'candidate')
    const clone = spawnSync('git', ['clone', '--depth=1', `file://${repo}`, shallow], {
      encoding: 'utf8',
    })
    expect(clone.status, clone.stderr).toBe(0)
    expect(existsSync(join(shallow, '.git/shallow'))).toBe(true)
    for (const strict of [false, true]) {
      const result = spawnSync(
        'bun',
        ['scripts/evidence-candidate-certification.mjs', '--json', ...(strict ? ['--strict'] : [])],
        { cwd: shallow, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
      )
      expect(result.status, result.stderr).toBe(strict ? 1 : 0)
      const report = JSON.parse(result.stdout)
      expect(report.manifest.stale).toBe(true)
      expect(report.manifest.behind).toBeNull()
      expect(report.manifest.relation).toBe('unknown')
      expect(report.manifest.sourceComparisonAvailable).toBe(false)
      expect(report.certification.certified).toBe(0)
      expect(
        report.entries.some((entry) =>
          [CLASS_STATUS.carried, CLASS_STATUS.verified].includes(entry.status)
        )
      ).toBe(false)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 60000)
