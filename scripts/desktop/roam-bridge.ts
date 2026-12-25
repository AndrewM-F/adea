// Stages Pi Roam's bridge: the small program that speaks Roam's own SDK for the desktop app, on the
// Node that comes with Roam. Its source is public in the plugins repository. The pin
// (shell/src/pi-device/roam-bridge-pin.json) names a commit and the digest of its files; they are
// fetched, kept only when they match, and built here into the one file that the app ships.
//
// The host module for apps/desktop/scripts/roam-bridge.ts, whose IO runs on Effect.
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import { hostCommandEffect } from '../tooling/host-command.ts'
import { HostOperationFailure, hostSync, runHostEffect } from '../tooling/host-effect.ts'

/** The checked-in pin: a commit of the plugins repository and `sourceDigest` of its bridge files. */
export type RoamBridgePin = { commit: string; sha256: string }

const REPOSITORY = 'https://gitlab.com/adea-ai/ade/plugins.git'
const FETCH_ATTEMPTS = 3
/** The bridge, and the one helper it shares with an example. */
const SOURCES = ['roam-bridge', 'examples/roam-session-reader'] as const
const shellRoot = join(
  dirname(dirname(dirname(fileURLToPath(import.meta.url)))),
  'apps',
  'desktop',
  'shell'
)
const pinFile = join(shellRoot, 'src', 'pi-device', 'roam-bridge-pin.json')

const digest = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')
const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

/** One digest over every file's path and bytes, whatever order or archive they came in. */
export function sourceDigest(root: string): string {
  const lines: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else lines.push(`${relative(root, path).split(sep).join('/')} ${digest(readFileSync(path))}`)
    }
  }
  walk(root)
  lines.sort()
  return digest(lines.join('\n'))
}

const run = (command: string, args: readonly string[], cwd: string) =>
  hostCommandEffect(command, args, { capture: true, cwd })

/** The digest is over the committed bytes, whatever this machine does to line ends. */
const git = (directory: string, ...args: string[]) =>
  run('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], directory)

/** The commit's bridge files, in their repository layout, under `directory`. Through git and not
 * GitLab's archives, which refuse a build machine after a few downloads in a minute. */
const fetchSource = (commit: string, directory: string, repository: string) =>
  Effect.gen(function* () {
    yield* git(directory, 'init', '--quiet')
    for (let attempt = 1; ; attempt += 1) {
      const { status, stderr } = yield* git(
        directory,
        'fetch',
        '--quiet',
        '--depth=1',
        repository,
        commit
      )
      if (status === 0) break
      if (attempt === FETCH_ATTEMPTS)
        return yield* fail(`Fetching the Pi Roam bridge source failed: ${stderr.trim()}`)
    }
    const { status, stderr } = yield* git(
      directory,
      'checkout',
      '--quiet',
      commit,
      '--',
      ...SOURCES
    )
    if (status !== 0) return yield* fail(`The Pi Roam bridge source is not there: ${stderr.trim()}`)
    yield* hostSync(() => rmSync(join(directory, '.git'), { recursive: true, force: true }))
  })

const scratch = Effect.acquireRelease(
  hostSync(() => mkdtempSync(join(tmpdir(), 'adea-roam-bridge-'))),
  (directory) =>
    hostSync(() => rmSync(directory, { recursive: true, force: true })).pipe(Effect.ignore)
)

const build = (source: string, outfile: string) =>
  Effect.gen(function* () {
    // Roam's packages stay out: they are loaded from the release that the bridge talks to.
    const { status, stderr } = yield* run(
      'bun',
      [
        'build',
        'bridge.ts',
        '--target=node',
        '--format=esm',
        '--external=@earendil-works/*',
        `--outfile=${outfile}`,
      ],
      join(source, 'roam-bridge')
    )
    if (status !== 0) return yield* fail(`Building the Pi Roam bridge failed: ${stderr}`)
  })

export type StageRoamBridgeOptions = {
  pin?: RoamBridgePin
  directory?: string
  /** A plugins checkout to build from instead of the pin; development builds only. */
  source?: string | undefined
  repository?: string
}

function stageRoamBridgeEffect({
  pin,
  directory = join(shellRoot, 'build', 'roam-bridge'),
  source,
  repository = REPOSITORY,
}: StageRoamBridgeOptions): Effect.Effect<string, HostOperationFailure> {
  return Effect.gen(function* () {
    const target = join(directory, 'bridge.mjs')
    const record = join(directory, 'source.json')
    const next = `${target}.next`
    yield* hostSync(() => mkdirSync(directory, { recursive: true }))
    if (source) {
      yield* hostSync(() => rmSync(record, { force: true }))
      yield* build(source, next)
      yield* hostSync(() => renameSync(next, target))
      return target
    }
    const { commit, sha256 } =
      pin ?? (yield* hostSync(() => JSON.parse(readFileSync(pinFile, 'utf8')) as RoamBridgePin))
    if (!/^[0-9a-f]{40}$/.test(commit) || !/^[0-9a-f]{64}$/.test(sha256))
      return yield* fail('The Pi Roam bridge pin is malformed')
    const staged = yield* hostSync(() =>
      existsSync(target) && existsSync(record)
        ? (JSON.parse(readFileSync(record, 'utf8')) as { source?: string; bridge?: string })
        : undefined
    )
    if (
      staged?.source === sha256 &&
      staged.bridge === (yield* hostSync(() => digest(readFileSync(target))))
    )
      return target
    // Never leave another commit's bridge where a build would copy it.
    yield* hostSync(() => {
      rmSync(target, { force: true })
      rmSync(record, { force: true })
    })
    yield* Effect.scoped(
      Effect.gen(function* () {
        const files = yield* scratch
        yield* fetchSource(commit, files, repository)
        if ((yield* hostSync(() => sourceDigest(files))) !== sha256)
          return yield* fail(`The Pi Roam bridge at ${commit} does not match its pinned sha256`)
        yield* build(files, next)
      })
    )
    yield* hostSync(() => {
      renameSync(next, target)
      const bridge = digest(readFileSync(target))
      writeFileSync(record, `${JSON.stringify({ commit, source: sha256, bridge })}\n`)
    })
    return target
  })
}

/**
 * Stages the bridge into build/roam-bridge for the shell build's copy stage. A bridge already
 * staged from the pinned source is reused.
 */
export function stageRoamBridge(options: StageRoamBridgeOptions = {}): Promise<string> {
  return runHostEffect(stageRoamBridgeEffect(options))
}

/** Points the pin at a commit of the plugins repository. */
export function pinRoamBridge(commit: string, file: string = pinFile): Promise<RoamBridgePin> {
  return runHostEffect(
    Effect.scoped(
      Effect.gen(function* () {
        if (!/^[0-9a-f]{40}$/.test(commit)) return yield* fail('Name the full commit to pin')
        const files = yield* scratch
        yield* fetchSource(commit, files, REPOSITORY)
        const pin = { commit, sha256: yield* hostSync(() => sourceDigest(files)) }
        yield* hostSync(() => writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`))
        return pin
      })
    )
  )
}
