// CI-only interception of the pinned Electrobun launcher's single app worker.
import { resolve, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { installRendererProbe } from './desktop-renderer-probe.mjs'

export function installWorkerInterceptor(globals, entry, bootstrap) {
  if (!entry || !bootstrap || typeof globals.Worker !== 'function')
    throw new Error('Missing worker guard context')
  const Original = globals.Worker
  let used = false
  class GuardedWorker extends Original {
    constructor(path, options) {
      if (
        used ||
        typeof path !== 'string' ||
        resolve(path) !== resolve(entry) ||
        (options !== undefined &&
          (options === null ||
            typeof options !== 'object' ||
            Object.getPrototypeOf(options) !== Object.prototype ||
            Reflect.ownKeys(options).length !== 0))
      )
        throw new Error('Unexpected Electrobun worker')
      used = true
      super(bootstrap)
    }
  }
  if (!Reflect.set(globals, 'Worker', GuardedWorker) || globals.Worker !== GuardedWorker)
    throw new Error('Cannot install application worker guard')
}

function denyWorker() {
  throw new Error('Nested workers forbidden in CI startup')
}

export async function guardedWorkerStart(runtime, env, globals = globalThis) {
  const nonce = env.ADEA_RELEASE_RENDERER_NONCE
  const entry = env.ADEA_RELEASE_WORKER_ENTRY
  const ack = env.ADEA_RELEASE_WORKER_ACK
  const permit = env.ADEA_RELEASE_WORKER_PERMIT
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    !/^[a-f0-9]{48}$/.test(nonce ?? '') ||
    !entry ||
    !ack ||
    !permit
  )
    throw new Error('Missing worker guard context')
  let traceCount = 0
  const probeStages = new Set([
    'probe-request-rejected',
    'probe-path-mismatch',
    'probe-method-mismatch',
    'probe-origin-mismatch',
    'probe-origin-absent',
    'probe-origin-null',
    'probe-origin-other',
    'probe-referrer-absent',
    'probe-referrer-root',
    'probe-referrer-other',
    'probe-fetch-site-absent',
    'probe-fetch-site-same-origin',
    'probe-fetch-site-other',
    'probe-guard-missing',
    'probe-bootstrap-missing',
    'probe-unexpected-activity',
    'probe-evidence-invalid',
    'probe-write-failed',
    'probe-body-invalid',
    'probe-accepted',
  ])
  const recordedProbeStages = new Set()
  const trace = (event) => {
    if (!env.ADEA_RELEASE_TRACE) return
    if (probeStages.has(event)) {
      if (recordedProbeStages.has(event)) return
      recordedProbeStages.add(event)
      appendFileSync(env.ADEA_RELEASE_TRACE, event + '\n')
    } else if (traceCount++ < 128) appendFileSync(env.ADEA_RELEASE_TRACE, event + '\n')
  }
  installRendererProbe(
    runtime,
    {
      nonce,
      port: Number(env.ADEA_SHELL_PORT),
      output: env.ADEA_RELEASE_RENDERER_OUTPUT,
      assetRoot: join(dirname(entry), '../client/start-assets'),
    },
    undefined,
    globals,
    trace
  )
  trace('guard-installed')
  if (!Reflect.set(globals, 'Worker', denyWorker) || globals.Worker !== denyWorker)
    throw new Error('Cannot block nested workers')
  // The native installer may exit before this guarded runtime; let the
  // disposable qualification harness identify this exact process safely.
  if (env.ADEA_RELEASE_WORKER_PID)
    writeFileSync(env.ADEA_RELEASE_WORKER_PID, `${nonce}\n${process.pid}\n`, { flag: 'wx' })
  writeFileSync(ack, nonce + '\n', { flag: 'wx' })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    try {
      if (readFileSync(permit, 'utf8') === nonce + '\n') {
        trace('entry-permitted')
        return pathToFileURL(entry).href
      }
      throw new Error('Invalid worker permit')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error('Worker guard permit missing')
}
