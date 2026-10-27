import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'

const preload = new URL('./desktop-renderer-preload.mjs', import.meta.url).href
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('real Bun parent and worker guard before entry; outbound and nested worker are denied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-worker-fixture-'))
  const entry = join(root, 'entry.mjs'),
    ack = join(root, 'ack'),
    permit = join(root, 'permit')
  const started = join(root, 'started'),
    parent = join(root, 'parent.mjs')
  const nonce = 'a'.repeat(48)
  writeFileSync(
    entry,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(started)}, 'started'); let denied = false; try { await fetch('https://example.invalid/sentinel') } catch { denied = true } let nested = false; try { new Worker('unused') } catch { nested = true } postMessage({denied,nested});`
  )
  writeFileSync(
    parent,
    `const w = new Worker(process.env.ADEA_RELEASE_WORKER_ENTRY); w.onmessage = e => { console.log(JSON.stringify(e.data)); w.terminate(); };`
  )
  const env = {
    ...process.env,
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    BUN_OPTIONS: `--preload=${preload}`,
    ADEA_RELEASE_WORKER_ENTRY: entry,
    ADEA_RELEASE_WORKER_ACK: ack,
    ADEA_RELEASE_WORKER_PERMIT: permit,
    ADEA_RELEASE_RENDERER_NONCE: nonce,
    ADEA_RELEASE_RENDERER_OUTPUT: join(root, 'proof'),
    ADEA_RELEASE_TRACE: join(root, 'trace'),
    ADEA_SHELL_PORT: '33333',
  }
  const child = spawn(process.execPath, [parent], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '',
    stderr = ''
  child.stdout.on('data', (data) => {
    stdout += data
  })
  child.stderr.on('data', (data) => {
    stderr += data
  })
  const exit = new Promise<number | null>((done) => child.on('exit', done))
  try {
    for (let i = 0; i < 100 && !existsSync(ack); i++) await pause(20)
    expect(existsSync(ack)).toBe(true)
    expect(readFileSync(ack, 'utf8')).toBe(nonce + '\n')
    expect(existsSync(started)).toBe(false)
    writeFileSync(permit, nonce + '\n')
    const result = await Promise.race([exit, pause(5000).then(() => 'timeout')])
    expect({ result, stderr }).toEqual({ result: 0, stderr: '' })
    expect(JSON.parse(stdout.trim())).toEqual({ denied: true, nested: true })
    expect(readFileSync(join(root, 'trace'), 'utf8')).toBe('guard-installed\nentry-permitted\n')
    expect(existsSync(started)).toBe(true)
  } finally {
    child.kill()
    rmSync(root, { recursive: true, force: true })
  }
})

test('interceptor rejects missing context and an unexpected worker path', async () => {
  const { installWorkerInterceptor } = await import('./desktop-worker-guard.mjs')
  const calls: any[][] = []
  class Original {
    constructor(...args: any[]) {
      calls.push(args)
    }
    marker() {
      return true
    }
  }
  const globals: any = { Worker: Original }
  expect(() => installWorkerInterceptor(globals, '', '/bootstrap')).toThrow()
  installWorkerInterceptor(globals, '/expected', '/bootstrap')
  expect(() => new globals.Worker('/wrong')).toThrow('Unexpected')
  for (const options of [
    { preload: ['/evil'] },
    { env: { ADEA_RELEASE_WORKER_ENTRY: '/evil' } },
    { type: 'module' },
    Object.create({ preload: ['/evil'] }),
    { [Symbol('hidden')]: true },
    null,
    'bad',
  ])
    expect(() => new globals.Worker('/expected', options)).toThrow('Unexpected')
  expect(calls).toEqual([])
  expect(() => new globals.Worker('/expected', {})).not.toThrow()
  expect(calls).toEqual([['/bootstrap']])
  expect(() => new globals.Worker('/expected')).toThrow('Unexpected')
})

test('worker startup fails closed on missing context or a wrong permit', async () => {
  const { guardedWorkerStart } = await import('./desktop-worker-guard.mjs')
  await expect(guardedWorkerStart({}, {})).rejects.toThrow('Missing worker guard context')
  const root = mkdtempSync(join(tmpdir(), 'adea-worker-negative-'))
  const ack = join(root, 'ack'),
    permit = join(root, 'permit')
  writeFileSync(permit, 'wrong\n')
  const globals: any = {
    fetch: async () => new Response('unexpected'),
    Worker: class {
      marker() {
        return true
      }
    },
  }
  const runtime: any = { serve() {} }
  try {
    await expect(
      guardedWorkerStart(
        runtime,
        {
          CI: 'true',
          GITHUB_ACTIONS: 'true',
          RUNNER_ENVIRONMENT: 'github-hosted',
          ADEA_RELEASE_RENDERER_NONCE: 'a'.repeat(48),
          ADEA_RELEASE_WORKER_ENTRY: join(root, 'entry.mjs'),
          ADEA_RELEASE_WORKER_ACK: ack,
          ADEA_RELEASE_WORKER_PERMIT: permit,
          ADEA_RELEASE_RENDERER_OUTPUT: join(root, 'proof'),
          ADEA_SHELL_PORT: '33333',
        },
        globals
      )
    ).rejects.toThrow('Invalid worker permit')
    expect(readFileSync(ack, 'utf8')).toBe('a'.repeat(48) + '\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('valid permit starts only after guard installation and blocks nested workers', async () => {
  const { guardedWorkerStart } = await import('./desktop-worker-guard.mjs')
  const root = mkdtempSync(join(tmpdir(), 'adea-worker-permit-'))
  const ack = join(root, 'ack'),
    permit = join(root, 'permit'),
    entry = join(root, 'entry.mjs')
  const nonce = 'b'.repeat(48)
  writeFileSync(permit, nonce + '\n')
  const globals: any = {
    fetch: async () => new Response('unsafe'),
    Worker: class {
      marker() {
        return true
      }
    },
  }
  let handler: any
  const runtime: any = {
    serve(options: any) {
      handler = options.fetch
    },
  }
  try {
    const result = await guardedWorkerStart(
      runtime,
      {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        RUNNER_ENVIRONMENT: 'github-hosted',
        ADEA_RELEASE_RENDERER_NONCE: nonce,
        ADEA_RELEASE_WORKER_ENTRY: entry,
        ADEA_RELEASE_WORKER_ACK: ack,
        ADEA_RELEASE_WORKER_PERMIT: permit,
        ADEA_RELEASE_RENDERER_OUTPUT: join(root, 'proof'),
        ADEA_RELEASE_TRACE: join(root, 'trace'),
        ADEA_SHELL_PORT: '33333',
      },
      globals
    )
    expect(result).toBe(require('node:url').pathToFileURL(entry).href)
    expect(readFileSync(ack, 'utf8')).toBe(nonce + '\n')
    expect(readFileSync(join(root, 'trace'), 'utf8')).toBe('guard-installed\nentry-permitted\n')
    for (let i = 0; i < 150; i++) runtime.serve({ hostname: 'other', port: 1 })
    expect(readFileSync(join(root, 'trace'), 'utf8').trim().split('\n')).toHaveLength(128)
    runtime.serve({ hostname: '127.0.0.1', port: 33333, fetch: () => new Response() })
    const invalid = () =>
      new Request('http://127.0.0.1:33333/__adea_release_probe/' + nonce, {
        method: 'POST',
        headers: { origin: 'http://other' },
        body: '{}',
      })
    expect((await handler(invalid(), {})).status).toBe(403)
    expect((await handler(invalid(), {})).status).toBe(403)
    const trace = readFileSync(join(root, 'trace'), 'utf8')
    expect(trace.match(/probe-origin-mismatch/g)).toHaveLength(1)
    expect(() => new globals.Worker('untrusted')).toThrow('Nested workers forbidden')
    await expect(globals.fetch('https://example.invalid/sentinel')).rejects.toThrow('non-loopback')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
