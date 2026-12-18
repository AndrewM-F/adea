#!/usr/bin/env node
// A reproducible replay of the pinned Vite+ client against the shared task-cache transport.
//
// The proof has three steps, in this order:
//
//   1. the pinned client runs a task and stores its output archive in the transport;
//   2. the **local task cache and the generated outputs are both removed**, so nothing is left that could satisfy
//      the replay locally;
//   3. the pinned client runs the same task again and has to fetch the entry from the transport.
//
// The replay only counts when the client says it took a remote cache hit and when the restored bytes are the bytes
// the first run wrote.
//
// The harness is offline: the transport is served on loopback over an in-memory store, the client is the pinned
// `vite-plus` package of this checkout, and the project it runs in is a throwaway directory that is removed at the end.
// Nothing outside the temporary directory is written, and no credential, endpoint or deployment is involved.
//
//   node scripts/build/cache/vp-r2-cache-replay.ts            (prints the result as JSON)
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from '../../tooling/host-effect.ts'
import { LIMITS, createTransport, handleRemoteCache, trustDomain } from './vp-r2-cache.ts'
import { createMemoryStore, type MemoryStore } from './vp-r2-cache-fixtures.ts'

/** The trust domain the transport is scoped by. */
interface TrustDomain {
  readonly id: string
  readonly namespace: string
  readonly client: string
  readonly toolchain: string
}

/** One request, as the transport adapter reads it. */
interface RemoteCacheRequest {
  readonly method: string | undefined
  readonly path: string
  readonly headers: Record<string, string>
  readonly body: Buffer | undefined
}

/**
 * The single-valued headers of a request. Node answers a header as `string | string[]`, and the
 * transport reads one value per name. A request's repeated headers are already joined into one
 * string by Node, so the array form only appears for response-only names such as `set-cookie`;
 * those are dropped rather than guessed at.
 */
function singleValuedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const single: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') single[name] = value
  }
  return single
}

/** The adapter's answer to one request. */
interface RemoteCacheAnswer {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Uint8Array
}

/** What one replay established, or why it reports that it could not run. */
export interface ReplayResult {
  readonly skipped: boolean
  readonly reason?: string
  readonly failed?: string
  readonly client?: string
  readonly runtime?: string
  readonly localCacheRemoved?: boolean
  readonly outputsRemoved?: boolean
  readonly firstExitCode?: number | null
  readonly secondExitCode?: number | null
  readonly remoteHit?: boolean
  readonly restored?: boolean
  readonly bytesMatch?: boolean
  readonly sha256?: string | null
  readonly expectedSha256?: string
  readonly output?: string
}

/** The digest of a set of bytes. */
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** The bytes the replayed task writes. They are written and read back byte for byte. */
const PAYLOAD = Buffer.from('adea-vp-r2-replay-payload\n', 'utf8')

/** The runtime that runs the pinned client: node when it is there, the running runtime otherwise. */
export const clientRuntimeEffect = hostSync(() => {
  const probe = spawnSync('node', ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return 'node'
  return process.execPath
})

/** The runtime that runs the pinned client: node when it is there, the running runtime otherwise. */
export function clientRuntime(): string {
  return runHostSync(clientRuntimeEffect)
}

/** The pinned client of this checkout: the `vite-plus` package and the version the manifest asks for. */
export const pinnedClientEffect = (root: string) =>
  hostSync((): { version: string; asked: string; bin: string } | null => {
    const manifest = join(root, 'node_modules', 'vite-plus', 'package.json')
    if (!existsSync(manifest)) return null
    const installed = (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version
    const asked = (
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        devDependencies?: Record<string, string>
      }
    ).devDependencies?.['vite-plus']
    if (!asked || !asked.includes(installed)) return null
    return { version: installed, asked, bin: join(root, 'node_modules', 'vite-plus', 'bin', 'vp') }
  })

/** The pinned client of this checkout: the `vite-plus` package and the version the manifest asks for. */
export function pinnedClient(root: string): { version: string; asked: string; bin: string } | null {
  return runHostSync(pinnedClientEffect(root))
}

/** A transport served on loopback: its port, and how to stop serving it. */
interface ServedTransport {
  readonly port: number
  readonly close: () => Promise<void>
}

/** Starts serving the transport on loopback, over an in-memory store. The caller closes it. */
function listenTransport(
  scope: TrustDomain,
  store: MemoryStore
): Effect.Effect<ServedTransport, HostOperationFailure> {
  return Effect.gen(function* () {
    const transport = createTransport({ scope, store })
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      let size = 0
      let refused = false
      request.on('data', (chunk: Buffer) => {
        // The adapter bounds the input it buffers: it never holds more than the transport accepts. What is over the
        // bound is drained, not kept, so the answer that follows is a single valid one.
        size += chunk.length
        if (size > LIMITS.maxRequestBytes) {
          refused = true
          chunks.length = 0
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        if (refused) {
          response.writeHead(413, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'the request is larger than the limit' }))
          return
        }
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        if (process.env.VP_R2_REPLAY_DEBUG)
          console.error('DEBUG request', request.method, url.pathname, 'bytes', chunks.length)
        handleRemoteCache(
          {
            method: request.method,
            path: url.pathname,
            headers: singleValuedHeaders(request.headers),
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          } satisfies RemoteCacheRequest,
          transport,
          { enabled: true, authorize: () => ({ allow: true, scope: scope.id }) }
        )
          .then((answer: RemoteCacheAnswer) => {
            response.writeHead(answer.status, answer.headers)
            response.end(answer.body.length ? answer.body : undefined)
          })
          .catch(() => {
            response.writeHead(500)
            response.end()
          })
      })
    })
    yield* hostNative(
      () => new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
    )
    const { port } = server.address() as AddressInfo
    return { port, close: () => new Promise<void>((done) => server.close(() => done())) }
  })
}

/** Serves the transport on loopback, over an in-memory store, for as long as the scope is open. */
export const serveTransportEffect = (scope: TrustDomain, store: MemoryStore) =>
  Effect.acquireRelease(listenTransport(scope, store), (bridge) =>
    Effect.promise(() => bridge.close())
  )

/** Serves the transport on loopback, over an in-memory store, for the duration of the replay. */
export function serveTransport(scope: TrustDomain, store: MemoryStore): Promise<ServedTransport> {
  return runHostEffect(listenTransport(scope, store))
}

/**
 * Runs the pinned client once and returns what it printed and how it ended. The client runs in its own process and the
 * run is awaited rather than blocked on: the transport is served by this process, so the event loop has to keep
 * running while the client talks to it. An interrupted run kills the client.
 */
function runClientEffect({
  root,
  project,
  runtime,
  port,
  cache,
}: {
  root: string
  project: string
  runtime: string
  port: number
  cache: string
}): Effect.Effect<{ code: number | null; output: string }, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        hostSync(() =>
          spawn(runtime, [join(root, 'node_modules', 'vite-plus', 'bin', 'vp'), 'run', 'emit'], {
            cwd: project,
            env: {
              ...process.env,
              VP_REMOTE_CACHE_URL: `http://127.0.0.1:${port}`,
              VP_REMOTE_CACHE: 'read-write',
              VITE_CACHE_PATH: cache,
              NO_COLOR: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        ),
        (owned: ChildProcess) =>
          Effect.sync(() => {
            if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL')
          })
      )
      return yield* Effect.callback<{ code: number | null; output: string }>((resume) => {
        let output = ''
        child.stdout?.on('data', (chunk) => {
          output += chunk.toString()
        })
        child.stderr?.on('data', (chunk) => {
          output += chunk.toString()
        })
        const timer = setTimeout(() => child.kill('SIGKILL'), 180_000)
        timer.unref?.()
        child.on('close', (code) => {
          clearTimeout(timer)
          resume(Effect.succeed({ code, output }))
        })
        return Effect.sync(() => clearTimeout(timer))
      })
    })
  )
}

/** The result of a replay that could not run, or of one that ran. */
type ReplayOutcome = ReplayResult

/**
 * Runs the replay. It returns `{ skipped: true }` when the pinned client is not installed in this checkout, so a
 * checkout without dependencies reports that plainly instead of failing.
 */
export const replayPinnedClientEffect = ({
  root = resolve(fileURLToPath(import.meta.url), '../../../..'),
} = {}): Effect.Effect<ReplayOutcome, HostOperationFailure> =>
  Effect.gen(function* () {
    const client = yield* pinnedClientEffect(root)
    if (!client)
      return {
        skipped: true,
        reason: 'the pinned vite-plus client is not installed in this checkout',
      }
    const runtime = yield* clientRuntimeEffect
    const scope = trustDomain({
      namespace: 'adea-ai/adea',
      client: client.version,
      toolchain: 'vp-r2-cache-replay',
    })
    const store = createMemoryStore()
    const payload = PAYLOAD.toString('base64')
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // The throwaway project, removed with everything in it when the replay ends.
        const project = yield* Effect.acquireRelease(
          hostSync(() => mkdtempSync(join(realpathSync(tmpdir()), 'vp-r2-replay-'))),
          (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
        )
        const cache = join(project, 'task-cache')
        yield* hostSync(() => {
          mkdirSync(join(project, 'node_modules'), { recursive: true })
          // The output directory is part of the fixture, not of the task's output: the task writes one file into it.
          // The replay removes that file, and the workspace shape stays the same, so the entry's own fingerprint still
          // holds.
          mkdirSync(join(project, 'out'), { recursive: true })
          symlinkSync(
            join(root, 'node_modules', 'vite-plus'),
            join(project, 'node_modules', 'vite-plus')
          )
          writeFileSync(
            join(project, 'package.json'),
            `${JSON.stringify({ name: 'vp-r2-replay', private: true, type: 'module', version: '0.0.0' }, null, 2)}\n`
          )
          writeFileSync(
            join(project, 'vite.config.ts'),
            [
              "import { defineConfig } from 'vite-plus'",
              '',
              'export default defineConfig({',
              '  run: {',
              '    tasks: {',
              '      emit: {',
              `        command: ${JSON.stringify(
                `${runtime} -e "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/payload.bin',Buffer.from('${payload}','base64'))"`
              )},`,
              '        cache: {',
              // The task writes `out/` itself, so the listing of `out` and the workspace root entry for it are not
              // inputs: the replay removes the generated outputs, and the entry has to survive that.
              "          input: [{ auto: true }, '!out', '!out/**'],",
              "          output: ['out/**'],",
              '        },',
              '      },',
              '    },',
              '  },',
              '})',
              '',
            ].join('\n')
          )
        })

        const bridge = yield* serveTransportEffect(scope, store)
        const first = yield* runClientEffect({ root, project, runtime, port: bridge.port, cache })
        if (first.code !== 0)
          return { skipped: false, failed: 'the first run did not finish', output: first.output }
        const produced = join(project, 'out', 'payload.bin')
        if (!(yield* hostSync(() => existsSync(produced))))
          return { skipped: false, failed: 'the first run wrote no output', output: first.output }
        const expected = yield* hostSync(() => readFileSync(produced))

        // The local task cache and the generated output are both removed, so the second run can only be served by
        // the transport: there is no local entry and no output file left to restore.
        const { localCacheRemoved, outputsRemoved } = yield* hostSync(() => {
          rmSync(cache, { recursive: true, force: true })
          rmSync(produced, { force: true })
          return { localCacheRemoved: !existsSync(cache), outputsRemoved: !existsSync(produced) }
        })

        const second = yield* runClientEffect({ root, project, runtime, port: bridge.port, cache })
        if (second.code !== 0)
          return { skipped: false, failed: 'the replay run did not finish', output: second.output }
        const restored = yield* hostSync(() =>
          existsSync(produced) ? readFileSync(produced) : null
        )
        return {
          skipped: false,
          client: client.version,
          runtime,
          localCacheRemoved,
          outputsRemoved,
          firstExitCode: first.code,
          secondExitCode: second.code,
          remoteHit: /remote cache hit/i.test(second.output),
          restored: restored !== null,
          bytesMatch: restored !== null && restored.equals(expected),
          sha256: restored === null ? null : digest(restored),
          expectedSha256: digest(expected),
          output: second.output,
        }
      })
    )
  })

/**
 * Runs the replay. It returns `{ skipped: true }` when the pinned client is not installed in this checkout, so a
 * checkout without dependencies reports that plainly instead of failing.
 */
export function replayPinnedClient(options: { root?: string } = {}): Promise<ReplayOutcome> {
  return runHostEffect(replayPinnedClientEffect(options))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(
    replayPinnedClientEffect().pipe(
      Effect.map((result) => {
        console.log(JSON.stringify(result, null, 2))
        const passed =
          result.skipped === true ||
          (result.remoteHit === true &&
            result.bytesMatch === true &&
            result.localCacheRemoved === true)
        process.exitCode = passed ? 0 : 1
      })
    )
  )
}
