import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import { parseJunit } from './junit.ts'

export { parseJunit }
export type { JunitReceipt } from './junit.ts'

// Evidence manifest validator for Adea #1225 (parent #1183, M18.03).
//
// The manifest maps each requirement and each A01–A40 acceptance id to:
//   1. repository evidence. Each reference names a repository key declared in
//      `repositories`; the key's `rootCommit` is its immutable identity, and its
//      `sourceSha` is the one revision every reference must resolve at. An optional `remote`
//      (an HTTPS clone URL on gitlab.com or github.com) is where the authorized read fetches it.
//      - `test-reference`: a test title appears in a *.test.* file at that revision.
//        This is a source-text match, so it also matches comments and strings.
//      - `execution-reference`: a recorded run at exactly that revision (`exitCode` 0,
//        status `passed`) whose JUnit receipt lists the title as passing.
//      Only runner-verified titles count. A declaration alone never verifies an id.
//   2. candidate records (packaged or deployed). A candidate declares the exact
//      source SHA of every repository the id references, a compatible contract
//      version, and a passing JUnit receipt of its own.
// `coverage: complete` is only accepted with criteria, each citing runner-verified
// tests, and no gaps. Anything else stays `pending` with its gaps listed. Local
// checkouts are used only when they contain the declared root commit. Otherwise the pinned
// commit is read through the authorized source (openAuthorizedCheckout), within bounds.
// Files are read only when they are regular, within the root, and under
// MAX_EVIDENCE_BYTES. Unmapped ids stay `pending`.
// Git reads run under explicit deadlines and output limits (runCommand). A failed or
// timed-out read fails the report closed as a `git read failed` schema error; it is never
// read as a missing file.

export const SCHEMA_VERSION = 1
export const ISSUE = 1225
export const HOME_REPOSITORY = 'adea'
export const MAX_EVIDENCE_BYTES = 1024 * 1024

/** Requirement ids named by #1225 traceability (`REQ 005,012,…`). */
export const REQUIREMENT_IDS: readonly string[] = Object.freeze(
  [
    '005',
    '012',
    '033',
    '059',
    '108',
    '118',
    '119',
    '120',
    '130',
    '131',
    '132',
    '133',
    '134',
    '135',
    '136',
    '150',
    '151',
    '153',
    '154',
    '155',
    '174',
    '175',
    '176',
    '177',
  ].map((number) => `REQ-${number}`)
)

/** Acceptance ids named by #1225 (`Tests: A01–A40`). */
export const ACCEPTANCE_IDS: readonly string[] = Object.freeze(
  Array.from({ length: 40 }, (_, index) => `A${String(index + 1).padStart(2, '0')}`)
)

export const REQUIRED_IDS: readonly string[] = Object.freeze([
  ...REQUIREMENT_IDS,
  ...ACCEPTANCE_IDS,
])

export const STATUS = Object.freeze({
  pending: 'pending',
  invalid: 'invalid',
  repoVerified: 'repo-verified',
  candidateCompatible: 'candidate-compatible',
})

/**
 * Where an id's remaining evidence comes from. It never changes an id's status: a disposition
 * says what would close the id, not that it is closed.
 *  - `repo-evidence`: exact repository evidence (file, test title, command) at the pin.
 *  - `needs-live-run`: the in-app live run on the first new dev build (`liveRun` names its steps).
 *  - `needs-packaged-candidate`: a packaged or deployed candidate run.
 *  - `superseded`: no longer applies; `supersededBy` links the issues or PRs that replaced it.
 */
export const DISPOSITION = Object.freeze({
  repoEvidence: 'repo-evidence',
  needsLiveRun: 'needs-live-run',
  needsPackagedCandidate: 'needs-packaged-candidate',
  superseded: 'superseded',
})

/** The steps of the in-app live run on the first new dev build. */
export const LIVE_RUN_STEPS: readonly string[] = Object.freeze([
  'lead-turn',
  'child-session',
  'child-cancel',
  'cap-and-alert',
  'relay-approval',
])

/** One repository declaration inside a manifest. */
export interface RepositoryDeclaration {
  name: string
  rootCommit: string
  sourceSha: string
  remote?: string
}

/** One test reference: a title that must appear in a `*.test.*` file at the pin. */
export interface TestReference {
  kind?: string
  repository: string
  path: string
  name: string
}

/** One execution reference: a recorded run whose JUnit receipt lists the title. */
export interface ExecutionReference {
  kind: string
  repository: string
  path: string
  name?: string
  sha256?: string
}

/** A source file the id relies on, checked for existence at the pin. */
export interface SourceReference {
  repository: string
  path: string
}

/** A test cited by repository, path and title. */
export interface TestCitation extends SourceReference {
  name: string
}

/** One criterion of complete coverage, citing runner-verified tests. */
export interface Criterion {
  text: string
  tests: readonly TestCitation[]
}

/** Where an id's remaining evidence comes from. */
export interface DispositionRecord {
  state: string
  note?: string
  liveRun?: readonly string[]
  supersededBy?: readonly {
    repository: string
    number: number
    url: string
    title: string
  }[]
}

/** One id's mapping in the manifest. */
export interface EvidenceEntry {
  id: string
  repoEvidence: readonly (TestReference | ExecutionReference)[]
  candidateEvidence: readonly ExecutionReference[]
  sourceReferences?: readonly SourceReference[]
  coverage?: string
  gaps?: readonly string[]
  criteria?: readonly Criterion[]
  disposition?: DispositionRecord
}

/** One repository checkout, read through git. Blobs come from committed trees, not the disk. */
export interface GitCheckout {
  commitExists(sha: string): boolean
  rootCommits(sha: string): string[]
  blobAtSha(sha: string, path: string): BlobAtSha | null
}

/** One blob at one revision, with the bytes read lazily. */
export interface BlobAtSha {
  regular: boolean
  mode: string
  size: number
  bytes(): Buffer
}

/** One working-tree file, or the reason it is not readable evidence. */
export type WorkingFile =
  | { outside: true; regular?: undefined; size?: undefined; bytes?: undefined }
  | { outside?: undefined; regular: boolean; size: number; bytes(): Buffer }

/** The I/O a validation reads through. */
export interface RepositoryIo {
  checkout(repository: string): GitCheckout | null
  workingFile(path: string): WorkingFile | null
  sources(): Record<string, string>
  close(): void
}

/** The document a manifest parses into, once its shape has been checked. */
export interface ManifestDocument {
  schemaVersion?: number
  issue?: number
  repositories: Record<string, RepositoryDeclaration>
  compatibility?: { contractVersions?: readonly string[] }
  entries: readonly EvidenceEntry[]
}

/** The report the validator returns. */
export interface ValidationReport {
  ok: boolean
  schemaErrors: string[]
  results: unknown[]
  counts: Record<string, number>
  dispositions?: Record<string, number>
}

const GITHUB_LINK =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9]\d*)$/

const CHANNELS = new Set(['packaged', 'deployed'])
const EXECUTION_SCHEMA = 'adea.evidence.execution.v1'
const CANDIDATE_SCHEMA = 'adea.evidence.candidate.v1'
const REGULAR_BLOB_MODES = new Set(['100644', '100755'])
const SHA = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const TEST_FILE = /\.test\.(ts|tsx|mjs|js)$/
const REPO_KEY = /^[a-z][a-z0-9-]{0,62}$/
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
// An optional per-repository clone URL for the authorized read, for a repository whose
// `owner/repo` name does not resolve on the default host. Only HTTPS on the two forges.
const REPO_REMOTE = /^https:\/\/(?:gitlab\.com|github\.com)(?:\/[A-Za-z0-9_.-]+){2,}\.git$/
const LS_TREE = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\s+(-|\d+)\t([\s\S]*)$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** A repo-relative POSIX path with no absolute prefix, `..`, `.`, or empty segment. */
export function safeRepoPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0 || path.startsWith('/')) return null
  if (path.includes('\\')) return null
  const segments = path.split('/')
  return segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ? null
    : path
}

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** One JSON document, or the reason it is not one. */
type ParsedJson = { value: unknown; error?: undefined } | { error: string; value?: undefined }

function parseJson(bytes: Buffer | Uint8Array): ParsedJson {
  try {
    return { value: JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown }
  } catch {
    return { error: 'not valid JSON' }
  }
}

// Every git read runs under an explicit deadline and an output limit. Lazy promisor fetches
// in a treeless clone run inside these calls, so a stalled transfer ends as a CommandError
// instead of blocking the validator or the test that asked for it. The GIT_HTTP_* settings
// also end a stalled transfer inside git itself.
export const GIT_READ_TIMEOUT_MS = 60_000
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_HTTP_LOW_SPEED_LIMIT: '1000',
  GIT_HTTP_LOW_SPEED_TIME: '30',
}
// git's wording for an object the repository does not have. Any other nonzero exit is a
// failed read, not an absent object.
const ABSENT_OBJECT = /Not a valid object name|bad object|unknown revision/

/** What a CommandError carries about the subprocess that produced it. */
export interface CommandErrorDetails {
  command?: string
  args?: readonly string[]
  status?: number | null
  signal?: string | null
  stderr?: string
}

/** A subprocess that produced no usable result. It is never read as an absent object or as empty output. */
export class CommandError extends Error {
  readonly code: string
  readonly command: string | undefined
  readonly args: readonly string[] | undefined
  readonly status: number | null
  readonly signal: string | null
  readonly stderr: string
  constructor(code: string, message: string, details: CommandErrorDetails = {}) {
    super(message)
    this.name = 'CommandError'
    this.code = code
    this.command = details.command
    this.args = details.args
    this.status = details.status ?? null
    this.signal = details.signal ?? null
    this.stderr = details.stderr ?? ''
  }
}

/** The `code` a failed spawn carries, when it carries one. */
function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined
}

/** The options one staged git read runs under. */
export interface RunCommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  encoding?: 'utf8' | 'buffer'
  maxBuffer?: number
}

/**
 * Run one subprocess under a deadline. A timeout, a signal, a spawn failure, a nonzero exit,
 * output over the limit or missing output throws a CommandError. Nothing returns null or a
 * partial result.
 */
const failWith = (error: unknown) => Effect.fail(new HostOperationFailure(error))

function runCommandEffect(
  command: string,
  args: readonly string[],
  options?: RunCommandOptions & { readonly encoding?: 'utf8' }
): Effect.Effect<string, HostOperationFailure>
function runCommandEffect(
  command: string,
  args: readonly string[],
  options: RunCommandOptions & { readonly encoding: 'buffer' }
): Effect.Effect<Buffer, HostOperationFailure>
function runCommandEffect(
  command: string,
  args: readonly string[],
  {
    cwd,
    env = process.env,
    timeoutMs = GIT_READ_TIMEOUT_MS,
    encoding = 'utf8',
    maxBuffer = MAX_EVIDENCE_BYTES * 4,
  }: RunCommandOptions = {}
): Effect.Effect<string | Buffer, HostOperationFailure> {
  return Effect.gen(function* () {
    const label = [command, args[0]].filter(Boolean).join(' ')
    const result = yield* hostSync(() =>
      spawnSync(command, [...args], {
        cwd,
        env,
        encoding,
        maxBuffer,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      })
    )
    const stderr = String(result.stderr ?? '')
    const spawnCode = errorCode(result.error)
    const fail = (code: string, message: string) =>
      failWith(
        new CommandError(code, message, {
          command,
          args,
          status: result.status ?? null,
          signal: result.signal ?? null,
          stderr,
        })
      )
    if (spawnCode === 'ETIMEDOUT')
      return yield* fail('timeout', `${label} timed out after ${timeoutMs} ms`)
    if (spawnCode === 'ENOBUFS')
      return yield* fail('output', `${label} wrote more than ${maxBuffer} bytes`)
    if (result.error)
      return yield* fail('spawn', `${label} could not run: ${spawnCode ?? result.error.message}`)
    if (result.signal) return yield* fail('signal', `${label} was stopped by ${result.signal}`)
    if (result.status !== 0) {
      return yield* fail(
        'nonzero',
        `${label} exited with status ${result.status}: ${stderr.trim().split('\n')[0] ?? ''}`
      )
    }
    if (result.stdout === null || result.stdout === undefined)
      return yield* fail('output', `${label} produced no output`)
    if (Buffer.byteLength(result.stdout) > maxBuffer)
      return yield* fail('output', `${label} wrote more than ${maxBuffer} bytes`)
    return result.stdout
  })
}

export function runCommand(
  command: string,
  args: readonly string[],
  options?: RunCommandOptions & { readonly encoding?: 'utf8' }
): string
export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions & { readonly encoding: 'buffer' }
): Buffer
export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions = {}
): string | Buffer {
  return options.encoding === 'buffer'
    ? runHostSync(runCommandEffect(command, args, { ...options, encoding: 'buffer' }))
    : runHostSync(runCommandEffect(command, args, { ...options, encoding: 'utf8' }))
}

/** One local checkout, read through git. Blobs come from committed trees, not the disk. */
export function gitCheckout(
  root: string,
  { git = 'git', timeoutMs = GIT_READ_TIMEOUT_MS }: { git?: string; timeoutMs?: number } = {}
): GitCheckout {
  const runEffect = (args: readonly string[]): Effect.Effect<string, HostOperationFailure> =>
    runCommandEffect(git, args, { cwd: root, timeoutMs, env: { ...process.env, ...GIT_ENV } })
  const runBytesEffect = (args: readonly string[]): Effect.Effect<Buffer, HostOperationFailure> =>
    runCommandEffect(git, args, {
      cwd: root,
      timeoutMs,
      encoding: 'buffer',
      env: { ...process.env, ...GIT_ENV },
    })
  return {
    commitExists(sha: string): boolean {
      return runHostSync(
        runEffect(['cat-file', '-e', `${sha}^{commit}`]).pipe(
          Effect.as(true),
          Effect.catch((failure) => {
            const error = failure.original
            if (
              error instanceof CommandError &&
              error.code === 'nonzero' &&
              ABSENT_OBJECT.test(error.stderr)
            ) {
              return Effect.succeed(false)
            }
            return Effect.fail(failure)
          })
        )
      )
    },
    rootCommits(sha: string): string[] {
      return runHostSync(
        runEffect(['rev-list', '--max-parents=0', sha]).pipe(
          Effect.map((output) => output.split('\n').filter(Boolean))
        )
      )
    },
    blobAtSha(sha: string, path: string): BlobAtSha | null {
      return runHostSync(
        runEffect(['ls-tree', '-l', '-z', sha, '--', path]).pipe(
          Effect.map((listing) => {
            const match = listing
              .split('\0')
              .map((line) => LS_TREE.exec(line))
              .filter((found): found is RegExpExecArray => Boolean(found))
              .find(([, , , , , name]) => name === path)
            if (!match) return null
            const [, mode, type, , size] = match
            return {
              regular: type === 'blob' && REGULAR_BLOB_MODES.has(mode),
              mode,
              size: size === '-' ? 0 : Number(size),
              bytes: () => runHostSync(runBytesEffect(['cat-file', 'blob', `${sha}:${path}`])),
            }
          })
        )
      )
    },
  }
}

/** Working-tree files under the home root. Symlinks resolving outside it are reported. */
function workingFiles(root: string): (path: string) => WorkingFile | null {
  const realRoot = runHostSync(hostSync(() => realpathSync(root)))
  return (path: string) =>
    runHostSync(
      Effect.gen(function* () {
        const real = yield* hostSync(() => realpathSync(resolve(realRoot, path))).pipe(
          Effect.orElseSucceed(() => null)
        )
        if (real === null) return null
        if (!real.startsWith(realRoot + sep)) return { outside: true } as WorkingFile
        const stat = yield* hostSync(() => statSync(real))
        return {
          regular: stat.isFile(),
          size: stat.size,
          bytes: () => runHostSync(hostSync(() => readFileSync(real))),
        } as WorkingFile
      })
    )
}

/**
 * Default I/O. `mapping` maps repository keys to local checkout paths and must include
 * the home repository, whose checkout also holds the working-tree artifact records.
 * A repository key with no mapping has no checkout, so its references stay invalid.
 */
// Authorized read of one pinned commit from its declared repository. It uses the git remote
// credentials the checkout already has, and no new ones. It fetches the commit graph only, with
// no trees or blobs. It deepens in bounded steps until the declared root is found as a
// parentless ancestor of the pin, until the history is complete, or until the last step. The
// trees of the pinned commit and the blobs at `paths` then arrive in one fetch each. Anything
// else at the pin loads lazily, one round trip per object. Nothing is unshallowed.
export const AUTHORIZED_DEPTH_STEPS: readonly number[] = Object.freeze([256, 1024, 4096, 16384])
const AUTHORIZED_SETUP_TIMEOUT_MS = 30_000
const AUTHORIZED_FETCH_TIMEOUT_MS = 120_000

// Commits listed in a bare repository's `shallow` file: the boundary of a truncated history.
function shallowBoundaryEffect(dir: string): Effect.Effect<Set<string>, HostOperationFailure> {
  const path = join(dir, 'shallow')
  return hostSync(() =>
    existsSync(path) ? new Set(readFileSync(path, 'utf8').split('\n').filter(Boolean)) : new Set()
  )
}

// An explicit `remoteBase` option (tests, mirrors) wins; then the declared `remote`; then GitHub.
function remoteUrl(
  name: string,
  remote: string | undefined,
  remoteBase: string | undefined
): string {
  if (remoteBase !== undefined) return `${remoteBase}${name}.git`
  if (typeof remote === 'string') return remote
  return `https://github.com/${name}.git`
}

/** The options an authorized read is opened with. */
export interface AuthorizedOptions {
  remoteBase?: string
  scratch?: string
  git?: string
  depthSteps?: readonly number[]
  timeoutMs?: number
  /** Paths the caller will read at the pin. Paths the pin does not have are ignored. */
  paths?: ReadonlySet<string>
}

/** One authorized read of a declared pin. */
export interface AuthorizedCheckout {
  checkout: GitCheckout
  depth: number
  found: boolean
  complete: boolean
  close(): void
}

/**
 * Open a bounded authorized read of one declared pin. The checkout answers only for the pinned
 * commit, and any other revision throws. A failed step throws a CommandError that names the
 * repository and the pin, after the temporary clone is removed. Call `close()` when done.
 */
function openAuthorizedCheckoutEffect(
  declaration: RepositoryDeclaration,
  options: AuthorizedOptions = {}
): Effect.Effect<AuthorizedCheckout, HostOperationFailure> {
  return Effect.gen(function* () {
    const { name, rootCommit, sourceSha: pin, remote } = declaration
    const {
      remoteBase,
      scratch = tmpdir(),
      git = 'git',
      depthSteps = AUTHORIZED_DEPTH_STEPS,
      timeoutMs = AUTHORIZED_FETCH_TIMEOUT_MS,
      paths = new Set<string>(),
    } = options
    if (depthSteps.length === 0)
      return yield* failWith(new Error('openAuthorizedCheckout needs at least one depth step'))
    const dir = yield* hostSync(() => mkdtempSync(join(scratch, 'adea-evidence-authorized-')))
    const close = () => runHostSync(hostSync(() => rmSync(dir, { recursive: true, force: true })))
    const run = (
      args: readonly string[],
      budget?: number
    ): Effect.Effect<string, HostOperationFailure> =>
      runCommandEffect(git, args, {
        cwd: dir,
        timeoutMs: budget,
        env: { ...process.env, ...GIT_ENV },
      })
    return yield* Effect.gen(function* () {
      const setup: readonly (readonly string[])[] = [
        ['init', '-q', '--bare'],
        ['config', 'remote.origin.url', remoteUrl(name, remote, remoteBase)],
        ['config', 'remote.origin.promisor', 'true'],
        ['config', 'remote.origin.partialclonefilter', 'tree:0'],
        ['config', 'extensions.partialClone', 'origin'],
      ]
      for (const args of setup) yield* run(args, Math.min(timeoutMs, AUTHORIZED_SETUP_TIMEOUT_MS))
      let roots: string[] = []
      let depth = 0
      let found = false
      let complete = false
      // git marks the commit at the depth limit as a boundary even when it has no parents. A
      // boundary is unresolved only while it still has parents. A commit without parents is a root.
      const hasParentsEffect = (sha: string) =>
        run(['cat-file', '-p', sha], GIT_READ_TIMEOUT_MS).pipe(
          Effect.map((content) => /^parent /m.test(content))
        )
      for (const step of depthSteps) {
        yield* run(
          ['fetch', '--quiet', '--no-tags', '--filter=tree:0', `--depth=${step}`, 'origin', pin],
          timeoutMs
        )
        depth = step
        const boundary = yield* shallowBoundaryEffect(dir)
        roots = (yield* run(['rev-list', '--max-parents=0', pin], GIT_READ_TIMEOUT_MS))
          .split('\n')
          .filter(Boolean)
        complete = true
        for (const sha of roots) {
          if (boundary.has(sha) && (yield* hasParentsEffect(sha))) {
            complete = false
            break
          }
        }
        found = roots.includes(rootCommit) && !(yield* hasParentsEffect(rootCommit))
        if (found || complete) break
      }
      if (!found && !complete) {
        return yield* failWith(
          new CommandError(
            'depth-limit',
            `pinned history is not complete within depth ${depth} and the root was not found`
          )
        )
      }
      if (paths.size > 0) {
        const fetchObjects = (filter: string, objects: readonly string[]) =>
          run(
            ['fetch', '--quiet', '--no-tags', `--filter=${filter}`, 'origin', ...objects],
            timeoutMs
          )
        const tree = /^tree ([0-9a-f]+)$/m.exec(yield* run(['cat-file', '-p', pin]))?.[1]
        if (tree) yield* fetchObjects('blob:none', [tree])
        const blobs = new Set<string>()
        for (const line of (yield* run(['ls-tree', '-r', '-z', pin])).split('\0')) {
          const [meta, path] = line.split('\t')
          const [, type, object] = meta.split(' ')
          if (type === 'blob' && paths.has(path)) blobs.add(object)
        }
        if (blobs.size > 0) yield* fetchObjects('tree:0', [...blobs])
      }
      const local = gitCheckout(dir, { timeoutMs: GIT_READ_TIMEOUT_MS })
      const reportedRoots = found ? [rootCommit] : roots
      // The pin never changes, and a manifest cites many titles in one file.
      const read = new Map<string, BlobAtSha | null>()
      const requirePin = (sha: string) => {
        if (sha !== pin) {
          throw new CommandError(
            'unpinned',
            `authorized read of ${name} answers only for ${pin}, not ${sha}`
          )
        }
      }
      return {
        checkout: {
          commitExists: (sha: string) => sha === pin && local.commitExists(sha),
          rootCommits: (sha: string) => {
            requirePin(sha)
            return [...reportedRoots]
          },
          blobAtSha: (sha: string, path: string) => {
            requirePin(sha)
            const known = read.get(path)
            if (known !== undefined) return known
            const blob = local.blobAtSha(sha, path)
            let bytes: Buffer | undefined
            const kept = blob && { ...blob, bytes: () => (bytes ??= blob.bytes()) }
            read.set(path, kept)
            return kept
          },
        },
        depth,
        found,
        complete,
        close,
      }
    }).pipe(
      Effect.catch((failure) => {
        close()
        const error = failure.original
        if (error instanceof CommandError) {
          return failWith(
            new CommandError(error.code, `cannot read ${pin} from ${name}: ${error.message}`, {
              command: error.command,
              args: error.args,
              status: error.status,
              signal: error.signal,
              stderr: error.stderr,
            })
          )
        }
        return Effect.fail(failure)
      })
    )
  })
}

export function openAuthorizedCheckout(
  declaration: RepositoryDeclaration,
  options: AuthorizedOptions = {}
): AuthorizedCheckout {
  return runHostSync(openAuthorizedCheckoutEffect(declaration, options))
}

/**
 * Checkouts for the declared repositories. A local checkout is used only when it proves the pinned
 * commit and its root. With `authorized` options, a repository that the local checkout cannot
 * prove is read through openAuthorizedCheckout instead. Sessions open lazily, and `close()`
 * removes them.
 */
export function repositoryIo(
  mapping: Record<string, string>,
  {
    manifest = null,
    authorized = null,
  }: { manifest?: ManifestDocument | null; authorized?: AuthorizedOptions | null } = {}
): RepositoryIo {
  const home = mapping[HOME_REPOSITORY]
  if (typeof home !== 'string') throw new Error(`repository mapping needs ${HOME_REPOSITORY}`)
  const locals = new Map<string, GitCheckout>(
    Object.entries(mapping).map(([key, path]) => [key, gitCheckout(resolve(path))])
  )
  const chosen = new Map<string, GitCheckout | null>()
  const sources: Record<string, string> = {}
  const sessions: AuthorizedCheckout[] = []
  const checkout = (repository: string): GitCheckout | null => {
    if (chosen.has(repository)) return chosen.get(repository) ?? null
    const local = locals.get(repository) ?? null
    const declaration = isObject(manifest?.repositories)
      ? manifest.repositories[repository]
      : undefined
    const pinned = Boolean(
      isObject(declaration) &&
      typeof declaration.name === 'string' &&
      REPO_NAME.test(declaration.name) &&
      typeof declaration.rootCommit === 'string' &&
      SHA.test(declaration.rootCommit) &&
      typeof declaration.sourceSha === 'string' &&
      SHA.test(declaration.sourceSha)
    )
    let result: GitCheckout | null = local
    sources[repository] = local ? 'local' : 'unmapped'
    if (authorized && pinned && declaration && !(local && proves(local, declaration))) {
      const session = openAuthorizedCheckout(declaration, {
        paths: citedPaths(manifest, repository),
        ...authorized,
      })
      sessions.push(session)
      result = session.checkout
      sources[repository] =
        `authorized (depth ${session.depth}${session.complete ? ', history complete' : ''})`
    }
    chosen.set(repository, result)
    return result
  }
  return {
    checkout,
    workingFile: workingFiles(resolve(home)),
    sources: () => ({ ...sources }),
    close: () => {
      for (const session of sessions) session.close()
    },
  }
}

// Every path the manifest cites in one repository, wherever in an entry it is cited.
function citedPaths(value: unknown, repository: string, paths = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) citedPaths(item, repository, paths)
  } else if (isObject(value)) {
    if (value['repository'] === repository && typeof value['path'] === 'string') {
      paths.add(value['path'])
    }
    for (const item of Object.values(value)) citedPaths(item, repository, paths)
  }
  return paths
}

// A local checkout proves a declared pin when it has the commit and the root is one of its roots.
function proves(local: GitCheckout, declaration: RepositoryDeclaration): boolean {
  return (
    local.commitExists(declaration.sourceSha) &&
    local.rootCommits(declaration.sourceSha).includes(declaration.rootCommit)
  )
}

function checkTestReference(
  item: TestReference,
  checkout: GitCheckout,
  manifest: ManifestDocument
): string | null {
  if (!TEST_FILE.test(item.path)) return 'test-reference must name a *.test.* file'
  if (typeof item.name !== 'string' || item.name.length === 0) {
    return 'test-reference must name the test title'
  }
  const sha = manifest.repositories[item.repository].sourceSha
  const blob = checkout.blobAtSha(sha, item.path)
  if (blob === null) return `${item.repository}:${item.path} does not exist at ${sha}`
  if (!blob.regular) return `${item.repository}:${item.path} is not a regular file`
  if (blob.size > MAX_EVIDENCE_BYTES) {
    return `${item.repository}:${item.path} exceeds ${MAX_EVIDENCE_BYTES} bytes`
  }
  const source = blob.bytes().toString('utf8')
  const quoted = [`'${item.name}'`, `"${item.name}"`, `\`${item.name}\``]
  if (!quoted.some((literal) => source.includes(literal))) {
    return `test title "${item.name}" is not declared in ${item.repository}:${item.path} at ${sha}`
  }
  return null
}

/** A bounded read of one artifact: its bytes, or the problem that stopped the read. */
type ArtifactRead = { bytes: Buffer } | { problem: string }

/** A parsed artifact record: the JSON document, or the problem that stopped the read. */
type RecordRead = { record: Record<string, unknown> } | { problem: string }

/** Bounded, hash-pinned bytes: size is checked before any read. */
function readBytes(item: { path: string; sha256?: string }, io: RepositoryIo): ArtifactRead {
  const file = io.workingFile(item.path)
  if (file === null) return { problem: `${item.path} is missing` }
  if (file.outside) return { problem: `${item.path} resolves outside the repository root` }
  if (!file.regular) return { problem: `${item.path} is not a regular file` }
  if (file.size > MAX_EVIDENCE_BYTES) {
    return { problem: `${item.path} exceeds ${MAX_EVIDENCE_BYTES} bytes` }
  }
  const bytes = file.bytes()
  if (!SHA256.test(item.sha256 ?? '') || sha256Hex(bytes) !== item.sha256) {
    return { problem: `${item.path} does not match sha256` }
  }
  return { bytes }
}

function readRecord(item: { path: string; sha256?: string }, io: RepositoryIo): RecordRead {
  const read = readBytes(item, io)
  if ('problem' in read) return { problem: read.problem }
  const parsed = parseJson(read.bytes)
  if (parsed.error) return { problem: `${item.path} is ${parsed.error}` }
  if (!isObject(parsed.value)) return { problem: `${item.path} must be a JSON object` }
  return { record: parsed.value }
}

/** An evidence envelope read back: its record and the titles it lists, or the problem that stopped it. */
type EnvelopeRead =
  | { record: Record<string, unknown>; passing: Set<string>; failed: Set<string> }
  | { problem: string }

/**
 * An evidence envelope is one hashed artifact that carries its own binding: the
 * repository, the revision, the file, and the runner's JUnit document. Its per-testcase
 * counts must equal its claimed summary. Returns the titles it lists as passing and failing.
 */
function readEnvelope(
  item: { path: string; sha256?: string },
  io: RepositoryIo,
  schema: string
): EnvelopeRead {
  const read = readRecord(item, io)
  if ('problem' in read) return { problem: read.problem }
  const record = read.record
  if (record.schema !== schema) return { problem: `${item.path} is not a ${schema} envelope` }
  const junit = typeof record.junit === 'string' ? parseJunit(record.junit) : null
  if (junit === null) return { problem: `${item.path} junit is not JUnit testcases` }
  const summary = isObject(record.summary) ? record.summary : {}
  if (junit.passCount !== summary.pass || junit.failCount !== summary.fail) {
    return {
      problem: `${item.path} junit counts ${junit.passCount}/${junit.failCount} do not match its summary`,
    }
  }
  return {
    record,
    passing: new Set([...junit.passed].filter((title) => !junit.failed.has(title))),
    failed: junit.failed,
  }
}

/** One execution reference's result: the file it covers and the titles that passed. */
export type ExecutionCheck =
  | { file: string; passing: Set<string>; record: Record<string, unknown> }
  | { problem: string }

/**
 * A runner-verified execution, bound inside the envelope to one repository and to the
 * pinned revision. A receipt copied from another repository or revision fails here.
 */
export function checkExecutionReference(
  item: ExecutionReference,
  id: string,
  io: RepositoryIo,
  manifest: ManifestDocument
): ExecutionCheck {
  const envelope = readEnvelope(item, io, EXECUTION_SCHEMA)
  if ('problem' in envelope) return { problem: envelope.problem }
  const { record } = envelope
  if (record.repository !== item.repository) {
    return {
      problem: `execution envelope names repository ${record.repository}, reference names ${item.repository}`,
    }
  }
  const sha = manifest.repositories?.[item.repository]?.sourceSha
  if (typeof sha !== 'string' || !SHA.test(sha))
    return { problem: 'execution reference has no pinned repository revision' }
  if (record.sourceSha !== sha) {
    return {
      problem: `execution envelope pins ${record.sourceSha}, ${item.repository} pins ${sha}`,
    }
  }
  if (record.executedAtHead !== sha) {
    return { problem: `executedAtHead ${record.executedAtHead} is not the pinned ${sha}` }
  }
  if (record.status !== 'passed') {
    return { problem: `execution envelope status is ${record.status}, not passed` }
  }
  if (record.exitCode !== 0) {
    return { problem: `execution envelope exit code is ${record.exitCode}, not 0` }
  }
  if (typeof record.command !== 'string' || record.command.length === 0) {
    return { problem: 'execution envelope must name the command' }
  }
  if (!Array.isArray(record.ids) || !record.ids.includes(id)) {
    return { problem: `execution envelope does not list ${id}` }
  }
  const file = safeRepoPath(record.file)
  if (file === null || !TEST_FILE.test(file)) {
    return { problem: 'execution envelope must name a *.test.* file' }
  }
  return { file, passing: envelope.passing, record }
}

function sourceProblems(
  entry: EvidenceEntry,
  io: RepositoryIo,
  manifest: ManifestDocument
): string[] {
  const problems: string[] = []
  for (const ref of entry.sourceReferences ?? []) {
    if (safeRepoPath(ref.path) === null) {
      problems.push(`unsafe source reference ${String(ref.path)}`)
      continue
    }
    const checkout = io.checkout(ref.repository)
    if (checkout === null) {
      problems.push(`no local checkout mapped for repository ${ref.repository}`)
      continue
    }
    const blob = checkout.blobAtSha(manifest.repositories[ref.repository].sourceSha, ref.path)
    if (blob === null || !blob.regular) {
      problems.push(`source ${ref.repository}:${ref.path} is not a regular file at the pinned SHA`)
    }
  }
  return problems
}

/** One candidate's result: the titles it covers, or the problem that stopped it. */
export type CandidateCheck =
  | { candidateId: string; repository: string; file: string; passing: Set<string> }
  | { problem: string }

/**
 * A candidate envelope is the candidate build's own run of one repository's test file. It
 * pins the exact source of every repository the id references, lists the id, and shows no
 * failing testcase. It can only cover scenario tests of its own repository and file.
 */
function checkCandidateEvidence(
  item: ExecutionReference,
  id: string,
  io: RepositoryIo,
  manifest: ManifestDocument,
  repositories: ReadonlySet<string>
): CandidateCheck {
  const envelope = readEnvelope(item, io, CANDIDATE_SCHEMA)
  if ('problem' in envelope) return { problem: envelope.problem }
  const { record } = envelope
  if (typeof record.candidateId !== 'string' || record.candidateId.length === 0) {
    return { problem: 'candidate envelope must name candidateId' }
  }
  const name = record.candidateId
  if (!CHANNELS.has(String(record.channel))) {
    return { problem: `candidate ${name} channel ${record.channel} is not packaged or deployed` }
  }
  if (!(manifest.compatibility?.contractVersions ?? []).includes(String(record.contractVersion))) {
    return { problem: `candidate ${name} contract ${record.contractVersion} is not compatible` }
  }
  if (record.status !== 'passed') return { problem: `candidate ${name} status is ${record.status}` }
  if (record.exitCode !== 0) {
    return { problem: `candidate ${name} exit code is ${record.exitCode}, not 0` }
  }
  if (!Array.isArray(record.ids) || !record.ids.includes(id)) {
    return { problem: `candidate ${name} does not list ${id}` }
  }
  if (!isObject(record.sources)) {
    return { problem: `candidate ${name} must declare sources per repository` }
  }
  for (const repository of repositories) {
    const sha = manifest.repositories[repository].sourceSha
    if (record.sources[repository] !== sha) {
      return { problem: `candidate ${name} does not declare sources.${repository} = ${sha}` }
    }
  }
  if (typeof record.repository !== 'string' || !repositories.has(record.repository)) {
    return {
      problem: `candidate ${name} runs tests of ${record.repository}, which this id does not reference`,
    }
  }
  const file = safeRepoPath(record.file)
  if (file === null || !TEST_FILE.test(file)) {
    return { problem: `candidate ${name} must name a *.test.* file` }
  }
  if (envelope.failed.size > 0 || envelope.passing.size === 0) {
    return { problem: `candidate ${name} test result is not all passing` }
  }
  return {
    candidateId: name,
    repository: record.repository,
    file,
    passing: envelope.passing,
  }
}

/** The verdict of one id: its status and the reasons it is not higher. */
export interface Evaluation {
  status: string
  reasons: string[]
}

const scenarioKey = (repository: string, path: string, name: string): string =>
  JSON.stringify([repository, path, name])

const intersect = (previous: Set<string> | undefined, next: Set<string>): Set<string> =>
  previous === undefined ? next : new Set([...previous].filter((title) => next.has(title)))

/** Receipts are scoped to one repository: the same path in another repository never matches. */
const receiptKey = (repository: string, path: string): string => JSON.stringify([repository, path])
const isVerified = (test: TestCitation, receipts: Map<string, Set<string>>): boolean =>
  receipts.get(receiptKey(test.repository, test.path))?.has(test.name) === true

function evaluate(
  id: string,
  entry: EvidenceEntry | undefined,
  io: RepositoryIo,
  manifest: ManifestDocument
): Evaluation {
  if (entry === undefined) return { status: STATUS.pending, reasons: ['no evidence mapped'] }
  const sources = sourceProblems(entry, io, manifest)
  if (sources.length > 0) return { status: STATUS.invalid, reasons: sources }
  const gapReasons = (entry.gaps ?? []).map((gap) => `gap: ${gap}`)

  if (entry.repoEvidence.length === 0) {
    if (entry.candidateEvidence.length > 0) {
      return {
        status: STATUS.invalid,
        reasons: ['candidate evidence requires an execution-reference'],
      }
    }
    return { status: STATUS.pending, reasons: ['no repository evidence mapped', ...gapReasons] }
  }

  const reasons: string[] = []
  const repositories = new Set<string>()
  // Repository + file -> titles that passed in every execution-reference for that file.
  const receipts = new Map<string, Set<string>>()
  const tests: TestCitation[] = []
  let executions = 0
  for (const item of entry.repoEvidence) {
    if (safeRepoPath(item.path) === null) {
      reasons.push(`unsafe evidence path ${String(item.path)}`)
      continue
    }
    repositories.add(item.repository)
    const checkout = io.checkout(item.repository)
    if (checkout === null) {
      reasons.push(`no local checkout mapped for repository ${item.repository}`)
      continue
    }
    if (item.kind === 'test-reference') {
      const test = item as TestReference
      tests.push(test)
      const problem = checkTestReference(test, checkout, manifest)
      if (problem) reasons.push(problem)
    } else if (item.kind === 'execution-reference') {
      executions += 1
      const result = checkExecutionReference(item as ExecutionReference, id, io, manifest)
      if ('problem' in result) reasons.push(result.problem)
      else {
        const key = receiptKey(item.repository, result.file)
        receipts.set(key, intersect(receipts.get(key), result.passing))
      }
    } else {
      reasons.push(`unknown repository evidence kind ${item.kind}`)
    }
  }
  if (reasons.length > 0) return { status: STATUS.invalid, reasons }
  for (const ref of entry.sourceReferences ?? []) repositories.add(ref.repository)

  const verified = tests.filter((test) => isVerified(test, receipts))
  const unverified = tests.filter((test) => !isVerified(test, receipts))

  if (executions === 0) {
    if (entry.candidateEvidence.length > 0) {
      return {
        status: STATUS.invalid,
        reasons: ['candidate evidence requires an execution-reference'],
      }
    }
    if (entry.coverage === 'complete') {
      return {
        status: STATUS.invalid,
        reasons: ['complete coverage requires an execution-reference'],
      }
    }
    return {
      status: STATUS.pending,
      reasons: ['declaration only, no execution-reference', ...gapReasons],
    }
  }
  if (verified.length === 0) {
    return {
      status: STATUS.invalid,
      reasons: ['no test-reference is a passing title in its receipt'],
    }
  }

  if (entry.coverage === 'partial') {
    if (entry.candidateEvidence.length > 0) {
      return {
        status: STATUS.invalid,
        reasons: ['partial coverage cannot carry candidate evidence'],
      }
    }
    return {
      status: STATUS.pending,
      reasons: [
        `runner-verified titles: ${verified.length}, source-text-only titles: ${unverified.length} (weaker)`,
        ...gapReasons,
      ],
    }
  }

  // Complete coverage is a claim. Every declared test must have passed in its receipt,
  // and every criterion must cite runner-verified tests from this entry.
  const failures = unverified.map(
    (test) =>
      `test-reference is not a passing title in its receipt: ${test.repository}:${test.path} "${test.name}"`
  )
  for (const criterion of entry.criteria ?? []) {
    const evidenced = criterion.tests.every((ref) =>
      verified.some(
        (test) =>
          test.repository === ref.repository && test.path === ref.path && test.name === ref.name
      )
    )
    if (!evidenced)
      failures.push(`criterion not evidenced by runner-verified tests: ${criterion.text}`)
  }
  if (failures.length > 0) return { status: STATUS.invalid, reasons: failures }

  if (entry.candidateEvidence.length === 0) {
    return { status: STATUS.repoVerified, reasons: ['candidate evidence pending'] }
  }

  // A candidate covers the criterion tests it actually ran: same repository, same file,
  // same title, passing, at the pinned sources. Every other criterion test stays explicitly missing.
  const covered = new Set<string>()
  for (const item of entry.candidateEvidence) {
    if (item?.kind !== 'candidate-reference' || safeRepoPath(item.path) === null) {
      reasons.push(`invalid candidate evidence reference for ${id}`)
      continue
    }
    const result = checkCandidateEvidence(item, id, io, manifest, repositories)
    if ('problem' in result) {
      reasons.push(result.problem)
    } else {
      for (const title of result.passing) {
        covered.add(scenarioKey(result.repository, result.file, title))
      }
    }
  }
  if (reasons.length > 0) return { status: STATUS.invalid, reasons }

  const missing = new Map<string, TestCitation>()
  for (const criterion of entry.criteria ?? []) {
    for (const ref of criterion.tests) {
      const key = scenarioKey(ref.repository, ref.path, ref.name)
      if (!covered.has(key)) missing.set(key, ref)
    }
  }
  if (missing.size > 0) {
    return {
      status: STATUS.repoVerified,
      reasons: [...missing.values()].map(
        (ref) =>
          `candidate evidence does not cover criterion test ${ref.repository}:${ref.path} "${ref.name}"`
      ),
    }
  }
  return { status: STATUS.candidateCompatible, reasons: [] }
}

/**
 * An optional disposition names where the id's remaining evidence comes from. A live run names
 * its steps; a superseded id links what replaced it and cannot claim complete coverage.
 */
function dispositionErrors(entry: EvidenceEntry): string[] {
  const { id, disposition } = entry
  if (disposition === undefined) return []
  const states: string[] = Object.values(DISPOSITION)
  if (!isObject(disposition) || !states.includes(disposition.state)) {
    return [`${id} disposition.state must be one of ${states.join(', ')}`]
  }
  const errors: string[] = []
  if (typeof disposition.note !== 'string' || disposition.note.length === 0) {
    errors.push(`${id} disposition must carry a note`)
  }
  const { liveRun, supersededBy } = disposition
  if (disposition.state === DISPOSITION.needsLiveRun) {
    if (
      !Array.isArray(liveRun) ||
      liveRun.length === 0 ||
      liveRun.some((step) => !LIVE_RUN_STEPS.includes(step)) ||
      new Set(liveRun).size !== liveRun.length
    ) {
      errors.push(`${id} needs-live-run must list distinct steps of ${LIVE_RUN_STEPS.join(', ')}`)
    }
  } else if (liveRun !== undefined) {
    errors.push(`${id} only needs-live-run may list liveRun`)
  }
  if (disposition.state === DISPOSITION.superseded) {
    const linked =
      Array.isArray(supersededBy) &&
      supersededBy.length > 0 &&
      supersededBy.every((link) => {
        const match =
          isObject(link) && typeof link.url === 'string' ? GITHUB_LINK.exec(link.url) : null
        return (
          Boolean(match) &&
          link.repository === match?.[1] &&
          link.number === Number(match?.[3]) &&
          typeof link.title === 'string' &&
          link.title.length > 0
        )
      })
    if (!linked) {
      errors.push(
        `${id} superseded must link each replacing issue or PR as { repository, number, url, title }`
      )
    }
    if (entry.coverage === 'complete')
      errors.push(`${id} superseded cannot claim complete coverage`)
  } else if (supersededBy !== undefined) {
    errors.push(`${id} only superseded may list supersededBy`)
  }
  return errors
}

/** Disposition counts over the #1225 ids; an id without one is `unassigned`. */
export function countDispositions(entries: unknown): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(
    Object.values(DISPOSITION).map((state) => [state, 0])
  )
  counts.unassigned = 0
  const byId = new Map<string, unknown>(
    (Array.isArray(entries) ? entries : [])
      .filter(isObject)
      .map((entry) => [String(entry.id), entry as unknown])
  )
  for (const id of REQUIRED_IDS) {
    const entry = byId.get(id)
    const disposition = isObject(entry) ? entry.disposition : undefined
    const state = isObject(disposition) ? disposition.state : undefined
    if (typeof state === 'string' && Object.hasOwn(counts, state) && state !== 'unassigned')
      counts[state] += 1
    else counts.unassigned += 1
  }
  return counts
}

/** A criterion cites tests by repository, path, and title; the repository must be declared. */
function criteriaErrors(
  entry: EvidenceEntry,
  repositories: Record<string, RepositoryDeclaration>
): string[] {
  const errors: string[] = []
  for (const criterion of entry.criteria ?? []) {
    const valid =
      isObject(criterion) &&
      typeof criterion.text === 'string' &&
      criterion.text.length > 0 &&
      Array.isArray(criterion.tests) &&
      criterion.tests.length > 0 &&
      criterion.tests.every(
        (ref) =>
          isObject(ref) &&
          typeof ref.repository === 'string' &&
          typeof ref.path === 'string' &&
          typeof ref.name === 'string'
      )
    if (!valid)
      errors.push(
        `${entry.id} criterion must name text and at least one test {repository, path, name}`
      )
    else
      for (const ref of criterion.tests) {
        if (!Object.hasOwn(repositories, ref.repository)) {
          errors.push(`${entry.id} criterion names undeclared repository ${ref.repository}`)
        }
      }
  }
  return errors
}

function manifestErrors(manifest: unknown, io: RepositoryIo): string[] {
  const errors: string[] = []
  if (!isObject(manifest)) return ['manifest must be a JSON object']
  // The document is validated field by field below; the cast states the shape the checks read.
  const document = manifest as unknown as ManifestDocument
  if (document.schemaVersion !== SCHEMA_VERSION)
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`)
  if (document.issue !== ISSUE) errors.push(`issue must be ${ISSUE}`)

  const repositories = document.repositories
  if (!isObject(repositories) || Object.keys(repositories).length === 0) {
    errors.push('repositories must be a non-empty object')
  } else if (!Object.hasOwn(repositories, HOME_REPOSITORY)) {
    errors.push(`repositories must include ${HOME_REPOSITORY}`)
  }
  for (const [key, repo] of Object.entries(isObject(repositories) ? repositories : {})) {
    if (!REPO_KEY.test(key)) {
      errors.push(`repository key ${key} must be lowercase letters, digits, or dashes`)
      continue
    }
    if (!isObject(repo) || typeof repo.name !== 'string' || !REPO_NAME.test(repo.name)) {
      errors.push(`${key}.name must be owner/repo`)
      continue
    }
    if (
      repo.remote !== undefined &&
      (typeof repo.remote !== 'string' || !REPO_REMOTE.test(repo.remote))
    ) {
      errors.push(`${key}.remote must be an https://gitlab.com/… or https://github.com/… .git URL`)
    }
    if (typeof repo.rootCommit !== 'string' || !SHA.test(repo.rootCommit)) {
      errors.push(`${key}.rootCommit must be a 40-character lowercase commit SHA`)
    }
    if (typeof repo.sourceSha !== 'string' || !SHA.test(repo.sourceSha)) {
      errors.push(`${key}.sourceSha must be a 40-character lowercase commit SHA`)
      continue
    }
    const checkout = io.checkout(key)
    if (checkout === null) continue
    if (!checkout.commitExists(repo.sourceSha)) {
      errors.push(`${key} sourceSha ${repo.sourceSha} is not a commit in its local checkout`)
    } else if (!checkout.rootCommits(repo.sourceSha).includes(repo.rootCommit)) {
      errors.push(`local checkout for ${key} is not ${repo.name} (root ${repo.rootCommit} absent)`)
    }
  }

  if (
    !isObject(document.compatibility) ||
    !Array.isArray(document.compatibility.contractVersions)
  ) {
    errors.push('compatibility.contractVersions must be an array')
  } else if (document.compatibility.contractVersions.some((v) => typeof v !== 'string' || !v)) {
    errors.push('compatibility.contractVersions must contain non-empty strings')
  }
  if (!Array.isArray(document.entries)) {
    errors.push('entries must be an array')
    return errors
  }
  const seen = new Set<string>()
  for (const entry of document.entries) {
    if (!isObject(entry) || typeof entry.id !== 'string') {
      errors.push('every entry must be an object with an id')
      continue
    }
    const mapped = entry as unknown as EvidenceEntry
    if (!REQUIRED_IDS.includes(mapped.id)) errors.push(`unknown id ${mapped.id}`)
    if (seen.has(mapped.id)) errors.push(`duplicate entry ${mapped.id}`)
    seen.add(mapped.id)
    if (!Array.isArray(mapped.repoEvidence) || !Array.isArray(mapped.candidateEvidence)) {
      errors.push(`${mapped.id} must list repoEvidence and candidateEvidence arrays`)
      continue
    }
    if (mapped.coverage !== 'complete' && mapped.coverage !== 'partial') {
      errors.push(`${mapped.id} coverage must be complete or partial`)
    } else if (mapped.coverage === 'partial') {
      if (
        !Array.isArray(mapped.gaps) ||
        mapped.gaps.length === 0 ||
        mapped.gaps.some((g) => typeof g !== 'string' || !g)
      ) {
        errors.push(`${mapped.id} partial coverage must list gaps`)
      }
    } else {
      if (mapped.gaps !== undefined)
        errors.push(`${mapped.id} complete coverage must not list gaps`)
      if (!Array.isArray(mapped.criteria) || mapped.criteria.length === 0) {
        errors.push(`${mapped.id} complete coverage must list criteria`)
      }
    }
    errors.push(...dispositionErrors(mapped))
    if (mapped.criteria !== undefined && !Array.isArray(mapped.criteria)) {
      errors.push(`${mapped.id} criteria must be an array`)
    } else {
      errors.push(...criteriaErrors(mapped, isObject(repositories) ? repositories : {}))
    }
    for (const item of mapped.repoEvidence) {
      if (
        !isObject(item) ||
        !isObject(repositories) ||
        !Object.hasOwn(repositories, String(item.repository))
      ) {
        errors.push(`${mapped.id} references unknown repository ${String(item.repository)}`)
      }
    }
    if (mapped.sourceReferences !== undefined) {
      if (!Array.isArray(mapped.sourceReferences)) {
        errors.push(`${mapped.id} sourceReferences must be an array`)
      } else {
        for (const ref of mapped.sourceReferences) {
          if (
            !isObject(ref) ||
            typeof ref.path !== 'string' ||
            !isObject(repositories) ||
            !Object.hasOwn(repositories, String(ref.repository))
          ) {
            errors.push(`${mapped.id} source reference must name a declared repository and path`)
          }
        }
      }
    }
  }
  return errors
}

/**
 * Validate a manifest against the #1225 id universe.
 *
 * Returns `{ ok, schemaErrors, results, counts }`. `ok` is false on any schema error
 * or invalid mapping. `strict` also requires every id to be candidate-compatible.
 */
function validateEvidenceManifestEffect(
  manifest: unknown,
  io: RepositoryIo,
  options: { strict?: boolean } = {}
): Effect.Effect<ValidationReport, HostOperationFailure> {
  return hostSync(() => validateChecked(manifest, io, options)).pipe(
    Effect.catch((failure) => {
      const error = failure.original
      // A git read that failed or timed out leaves the evidence unverified. Report it as a
      // schema error so the report fails closed: no partial pass, no skip, no "missing" file.
      if (!(error instanceof CommandError)) return Effect.fail(failure)
      const message = `git read failed (${error.code}): ${error.message}`
      return Effect.succeed({
        ok: false,
        schemaErrors: [message],
        results: [],
        counts: countStatuses([]),
      })
    })
  )
}

export function validateEvidenceManifest(
  manifest: unknown,
  io: RepositoryIo,
  options: { strict?: boolean } = {}
): ValidationReport {
  return runHostSync(validateEvidenceManifestEffect(manifest, io, options))
}

/** One id's validated result. */
export interface ValidationResult extends Evaluation {
  id: string
  group: string
  disposition: DispositionRecord | null
}

function validateChecked(
  manifest: unknown,
  io: RepositoryIo,
  { strict = false }: { strict?: boolean } = {}
): ValidationReport & { dispositions: Record<string, number> } {
  const schemaErrors = manifestErrors(manifest, io)
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      schemaErrors,
      results: [],
      counts: countStatuses([]),
      dispositions: countDispositions([]),
    }
  }
  const document = manifest as unknown as ManifestDocument

  const byId = new Map<string, EvidenceEntry>(document.entries.map((entry) => [entry.id, entry]))
  const results: ValidationResult[] = REQUIRED_IDS.map((id) => {
    const group = id.startsWith('REQ-') ? 'requirement' : 'acceptance'
    const disposition = byId.get(id)?.disposition ?? null
    return { id, group, ...evaluate(id, byId.get(id), io, document), disposition }
  })
  const counts = countStatuses(results)
  const dispositions = countDispositions(document.entries)
  const complete = counts[STATUS.candidateCompatible] === REQUIRED_IDS.length
  const ok = counts[STATUS.invalid] === 0 && (!strict || complete)
  return { ok, schemaErrors, results, counts, dispositions }
}

function countStatuses(results: readonly Evaluation[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(
    Object.values(STATUS).map((status) => [status, 0])
  )
  for (const result of results) counts[result.status] += 1
  return counts
}

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const defaultManifest = 'docs/plans/m18-evidence-manifest.json'

/** Human summary: the revisions checked, every invalid id, and the explicit certification state. */
function summarize(
  manifest: ManifestDocument,
  report: ValidationReport & { dispositions?: Record<string, number> },
  provenance: Record<string, string> = {}
): string {
  const lines: string[] = []
  const revisions = Object.entries(manifest.repositories ?? {})
    .map(([key, repo]) => `${key}@${repo?.sourceSha}`)
    .join(' ')
  lines.push(`revisions: ${revisions}`)
  if (Object.keys(provenance).length > 0) {
    lines.push(
      `sources: ${Object.entries(provenance)
        .map(([key, value]) => `${key} ${value}`)
        .join('; ')}`
    )
  }
  lines.push(JSON.stringify(report.counts))
  if (report.dispositions) lines.push(`dispositions: ${JSON.stringify(report.dispositions)}`)
  for (const error of report.schemaErrors) lines.push(`schema: ${error}`)
  const results = report.results as ValidationResult[]
  for (const result of results.filter((r) => r.status === STATUS.invalid)) {
    lines.push(`${result.id}: ${result.reasons.join('; ')}`)
  }
  if (report.schemaErrors.length === 0) {
    const pending = results.filter((r) => r.status === STATUS.pending).map((r) => r.id)
    if (pending.length > 0) lines.push(`pending: ${pending.join(' ')}`)
    for (const state of [
      DISPOSITION.needsLiveRun,
      DISPOSITION.needsPackagedCandidate,
      DISPOSITION.superseded,
    ]) {
      const ids = results.filter((r) => r.disposition?.state === state).map((r) => r.id)
      if (ids.length > 0) lines.push(`${state}: ${ids.join(' ')}`)
    }
    const certified = report.counts[STATUS.candidateCompatible]
    lines.push(
      certified === REQUIRED_IDS.length
        ? 'certification: complete'
        : `certification: incomplete (${certified} of ${REQUIRED_IDS.length} candidate-compatible)`
    )
  }
  if (report.schemaErrors.length === 0) {
    const withoutProof = REQUIRED_IDS.length - report.counts[STATUS.candidateCompatible]
    lines.push(
      withoutProof === 0
        ? 'candidate-compatible proof: complete'
        : `candidate-compatible proof: missing for ${withoutProof} of ${REQUIRED_IDS.length} ids`
    )
  }
  return lines.join('\n')
}

function runCliEffect(args: readonly string[]): Effect.Effect<void> {
  return Effect.scoped(
    Effect.gen(function* () {
      const strict = args.includes('--strict')
      const json = args.includes('--json')
      const localOnly = args.includes('--local-only')
      const mapping: Record<string, string> = { [HOME_REPOSITORY]: repoRoot }
      const positional: string[] = []
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]
        if (arg === '--repo') {
          const value = args[(index += 1)] ?? ''
          const equals = value.indexOf('=')
          if (equals <= 0) return yield* failWith(new Error('--repo expects key=path'))
          mapping[value.slice(0, equals)] = resolve(value.slice(equals + 1))
        } else if (!arg.startsWith('--')) {
          positional.push(arg)
        }
      }
      const manifestPath = resolve(repoRoot, positional[0] ?? defaultManifest)
      const manifest = yield* hostSync(
        () => JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown as ManifestDocument
      )
      const io = yield* Effect.acquireRelease(
        hostSync(() => repositoryIo(mapping, { manifest, authorized: localOnly ? null : {} })),
        (owned) => Effect.sync(() => owned.close())
      )
      const report = yield* validateEvidenceManifestEffect(manifest, io, { strict })
      yield* Effect.sync(() => {
        process.stdout.write(
          json
            ? `${JSON.stringify(report, null, 2)}\n`
            : `${summarize(manifest, report, io.sources())}\n`
        )
        if (strict && report.schemaErrors.length === 0 && !report.ok) {
          process.stdout.write('strict: not every id is candidate-compatible\n')
        }
        process.exitCode = report.ok ? 0 : 1
      })
    })
  ).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        const error = failure instanceof HostOperationFailure ? failure.original : failure
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        process.exitCode = 1
      })
    )
  )
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  runHostSync(runCliEffect(process.argv.slice(2)))
}
