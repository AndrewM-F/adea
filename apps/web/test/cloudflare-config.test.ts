import { describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import config, {
  CONTROL_PLANE_PRIVATE_ORIGIN,
  CONTROL_PLANE_VPC_SERVICE_ID,
  GUEST_SHARE_SWEEP_SCHEDULE,
  previewEnv,
  productionEnv,
} from '../cloudflare.config'
import { GUEST_REQUESTS_PER_MINUTE } from '../src/server/guest-share-request'

type Resolved = {
  accountId: string
  worker: {
    env: Record<string, { type: string; [key: string]: unknown }>
    compatibilityFlags: string[]
    name: string
    workersDev: boolean
    domains?: string[]
    previewUrls?: boolean
  }
}
const evaluate = (context: { isPreview: boolean; mode: string | undefined }) =>
  (config as unknown as (context: unknown) => Resolved)(context)

const productionEnvironment = productionEnv() as unknown as Resolved['worker']['env']
const productionHyperdriveId = productionEnvironment.HYPERDRIVE!.id as string
const productionAuthHyperdriveId = productionEnvironment.AUTH_HYPERDRIVE!.id as string
// This shared account store still holds non-application credentials and must stay out of previews.
const productionStoreId = 'b3a1b4e8427a4d23ac7925cc18a7a2ac'

const selection = {
  ADEA_PREVIEW_HYPERDRIVE_ID: '11111111111111111111111111111111',
  ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: '33333333333333333333333333333333',
  ADEA_PREVIEW_SECRETS_STORE_ID: '22222222222222222222222222222222',
  ADEA_PREVIEW_DATABASE_URL_SECRET: 'ADEA_PREVIEW_DATABASE_URL',
  ADEA_PREVIEW_AUTH_BASE_URL_SECRET: 'ADEA_PREVIEW_AUTH_BASE_URL',
  ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME: 'ADEA_PREVIEW_AUTH_COOKIE_SECRET',
  ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET: 'ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS',
}

// Run the installed cf binary against a synthetic API. The preload refuses every connection except
// this server, and the upload endpoint returns a sentinel error without accepting any content.
async function probeCfComparison(
  mode: 'unchanged' | 'removed-binding' | 'changed-zone',
  mutateComparator = false
) {
  const scratch = await mkdtemp(join(tmpdir(), 'adea-cf-comparison-'))
  const calls: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      calls.push(`${request.method} ${url.pathname}`)
      let result: unknown
      if (url.pathname.endsWith('/workers/services/example-worker')) {
        result = {
          id: 'test-service',
          default_environment: {
            environment: 'production',
            script: {
              tag: 'test',
              last_deployed_from: 'dash',
              compatibility_date: '2025-01-01',
              compatibility_flags: [],
            },
          },
        }
      } else if (url.pathname.endsWith('/scripts/example-worker/bindings')) {
        result = [
          { type: 'send_email', name: 'MAIL', allowed_sender_addresses: ['sender@example.test'] },
        ]
      } else if (url.pathname.endsWith('/workers/domains/records')) {
        result = [
          {
            hostname: 'app.example.test',
            zone_name: mode === 'changed-zone' ? 'other.test' : 'example.test',
            enabled: true,
            previews_enabled: false,
          },
        ]
      } else if (url.pathname.endsWith('/scripts/example-worker/subdomain')) {
        result = { enabled: false, previews_enabled: false }
      } else if (url.pathname.endsWith('/schedules')) {
        result = { schedules: [] }
      } else if (url.pathname.endsWith('/deployments')) {
        result = { deployments: [] }
      } else if (url.pathname.endsWith('/settings')) {
        result = {}
      } else if (request.method === 'POST' && url.pathname.endsWith('/versions')) {
        return Response.json(
          {
            success: false,
            errors: [{ code: 9999, message: 'FAKE_UPLOAD_REACHED' }],
            messages: [],
            result: null,
          },
          { status: 400 }
        )
      } else {
        return new Response(`unexpected request: ${request.method} ${url.pathname}`, {
          status: 500,
        })
      }
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result,
        result_info: { page: 1, per_page: 100, total_pages: 1, count: 0, total_count: 0 },
      })
    },
  })
  try {
    const output = join(scratch, '.cloudflare/output/v1/workers/default')
    await mkdir(join(output, 'bundle'), { recursive: true })
    await writeFile(
      join(scratch, '.cloudflare/output/v1/config.json'),
      JSON.stringify({ buildContext: { isPreview: false } })
    )
    await writeFile(
      join(output, 'worker.config.json'),
      JSON.stringify({
        name: 'example-worker',
        compatibilityDate: '2025-01-01',
        manifest: {
          type: 'complete',
          mainModule: 'index.js',
          modules: { 'index.js': { type: 'esm' } },
        },
        domains: ['app.example.test'],
        ...(mode === 'removed-binding'
          ? {}
          : {
              env: {
                MAIL: { type: 'send-email', allowedSenderAddresses: ['sender@example.test'] },
              },
            }),
      })
    )
    await writeFile(
      join(output, 'bundle/index.js'),
      'export default { fetch() { return new Response("ok") } }'
    )
    const fence = join(scratch, 'network-fence.cjs')
    await writeFile(
      fence,
      `const net = require('node:net'); const connect = net.Socket.prototype.connect; net.Socket.prototype.connect = function (...args) { const first = Array.isArray(args[0]) ? args[0][0] : args[0]; const options = typeof first === 'object' ? first : { port: first, host: args[1] }; if (options.host !== '127.0.0.1' || Number(options.port) !== ${server.port}) throw new Error('blocked non-fixture network connection'); return connect.apply(this, args) }`
    )
    // Mutation control: patch only the loaded copy of cf's comparator, never the installed package.
    // The exact replacement count is checked by the test so a changed bundle cannot silently pass.
    const mutation = join(scratch, 'mutation.mjs')
    await writeFile(
      mutation,
      `import { registerHooks } from 'node:module'; registerHooks({ load(url, context, next) { const result = next(url, context); if (url.includes('/cf/dist/') && result.source) { const source = result.source.toString(); const pattern = /nonDestructive:[A-Za-z_$][\\w$]*\\([A-Za-z_$][\\w$]*\\)/g; const matches = source.match(pattern) ?? []; if (matches.length === 1) { result.source = source.replace(pattern, 'nonDestructive:true'); process.stderr.write('CF_COMPARATOR_MUTATION_APPLIED\\n') } } return result } })`
    )
    const cf = dirname(dirname(Bun.fileURLToPath(import.meta.resolve('cf'))))
    const proc = Bun.spawn(
      [
        'node',
        ...(mutateComparator ? ['--import', mutation] : []),
        '-r',
        fence,
        join(cf, 'bin/cf'),
        'deploy',
        '--prebuilt',
      ],
      {
        cwd: scratch,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          HOME: scratch,
          USERPROFILE: scratch,
          TMPDIR: scratch,
          TEMP: scratch,
          TMP: scratch,
          CI: 'true',
          NO_COLOR: '1',
          CLOUDFLARE_ACCOUNT_ID: 'test-account',
          CLOUDFLARE_API_TOKEN: ['synthetic', 'token'].join('-'),
          CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${server.port}/client/v4`,
          CLOUDFLARE_SEND_METRICS: 'false',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    )
    const timeout = setTimeout(() => proc.kill(), 15_000)
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { calls, output: stdout + stderr, code }
    } finally {
      clearTimeout(timeout)
    }
  } finally {
    server.stop(true)
    await rm(scratch, { recursive: true, force: true })
  }
}

// A Preview Worker runs unreviewed pull-request code. These pin that a Preview
// build never emits a production data or credential binding on its own, and
// that the production build is exactly what it was.
describe('cloudflare.config.ts preview isolation', () => {
  test('only the production Worker defines and binds its Durable Objects, in both configs', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }) as unknown as {
      worker: { env: Record<string, unknown>; exports?: Record<string, unknown> }
    }
    expect(production.worker.env.PI_DEVICE_RELAY).toMatchObject({
      worker: 'octy-web',
      exportName: 'PiDeviceRelay',
    })
    expect(production.worker.env.PASSWORD_HASHER).toMatchObject({
      worker: 'octy-web',
      exportName: 'PasswordHasher',
    })
    expect(production.worker.env.REQUEST_RUNNER).toMatchObject({
      worker: 'octy-web',
      exportName: 'RequestRunner',
    })
    expect(production.worker.env.EXTERNAL_AGENT_RELAY).toMatchObject({
      worker: 'octy-web',
      exportName: 'ExternalAgentRelay',
    })
    expect(Object.keys(production.worker.exports ?? {})).toEqual([
      'PiDeviceRelay',
      'PasswordHasher',
      'RequestRunner',
      'ExternalAgentRelay',
    ])
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as {
      durable_objects: { bindings: unknown[] }
      exports: Record<string, unknown>
      migrations?: unknown
    }
    expect(wrangler.durable_objects.bindings).toEqual([
      { name: 'PI_DEVICE_RELAY', class_name: 'PiDeviceRelay' },
      { name: 'PASSWORD_HASHER', class_name: 'PasswordHasher' },
      { name: 'REQUEST_RUNNER', class_name: 'RequestRunner' },
      { name: 'EXTERNAL_AGENT_RELAY', class_name: 'ExternalAgentRelay' },
    ])
    expect(wrangler.exports).toEqual(production.worker.exports)
    expect(wrangler.exports).toEqual({
      PiDeviceRelay: { type: 'durable-object', storage: 'sqlite' },
      PasswordHasher: { type: 'durable-object', storage: 'sqlite' },
      RequestRunner: { type: 'durable-object', storage: 'sqlite' },
      ExternalAgentRelay: { type: 'durable-object', storage: 'sqlite' },
    })
    expect(wrangler.migrations).toBeUndefined()
  })

  test('the guest link routes have one per-address budget, in both configs and the code', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }) as unknown as {
      worker: { env: Record<string, unknown> }
    }
    expect(production.worker.env.GUEST_SHARE_LIMITER).toEqual({
      type: 'rate-limit',
      namespace: '4090',
      simple: { limit: GUEST_REQUESTS_PER_MINUTE, period: 60 },
    })
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { ratelimits?: unknown }
    expect(wrangler.ratelimits).toEqual([
      {
        name: 'GUEST_SHARE_LIMITER',
        namespace_id: '4090',
        simple: { limit: GUEST_REQUESTS_PER_MINUTE, period: 60 },
      },
    ])
  })

  test('the guest link sweep runs hourly in production, in both configs, and never on a Preview', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }) as unknown as {
      worker: { triggers?: unknown }
    }
    expect(production.worker.triggers).toEqual([
      { type: 'scheduled', schedule: GUEST_SHARE_SWEEP_SCHEDULE },
    ])
    expect(GUEST_SHARE_SWEEP_SCHEDULE).toBe('17 * * * *')
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { triggers?: unknown }
    expect(wrangler.triggers).toEqual({ crons: [GUEST_SHARE_SWEEP_SCHEDULE] })
    const before = Object.fromEntries(Object.keys(selection).map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, selection)
      const preview = evaluate({ isPreview: true, mode: 'preview' }) as unknown as {
        worker: { triggers?: unknown }
      }
      expect(preview.worker.triggers).toBeUndefined()
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('the Worker runs next to the production database, in both configs', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }) as unknown as {
      worker: { placement?: unknown }
    }
    expect(production.worker.placement).toEqual({ region: 'gcp:us-east4' })
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { placement?: unknown }
    expect(wrangler.placement).toEqual(production.worker.placement)
  })

  test('the release deployment enables incoming request cancellation', () => {
    const production = evaluate({ isPreview: false, mode: undefined })
    expect(production.worker.compatibilityFlags).toContain('enable_request_signal')
  })

  test('a production build keeps the full production binding set', () => {
    const production = evaluate({ isPreview: false, mode: undefined }).worker.env
    expect(Object.keys(production).toSorted()).toEqual([
      'ADEA_GUEST_ORIGIN',
      'ADEA_GUEST_SHARES',
      'ADEA_SIM_ORIGIN',
      'ASSETS',
      'AUTH_BASE_URL',
      'AUTH_DATABASE_URL',
      'AUTH_EMAIL',
      'AUTH_EMAIL_PROVIDER',
      'AUTH_HYPERDRIVE',
      'AUTH_RESEND_API_KEY',
      'AUTH_SECRET',
      'AUTH_TRUSTED_ORIGINS',
      'CF_VERSION_METADATA',
      'CONTROL_PLANE_API',
      'CONTROL_PLANE_ORIGIN',
      'CONTROL_PLANE_PROBE_WORKSPACE_ID',
      'CONTROL_PLANE_SIGNING_ISSUER',
      'CONTROL_PLANE_SIGNING_KEY',
      'CONTROL_PLANE_SIGNING_KEY_ID',
      'DATABASE_URL',
      'EXTERNAL_AGENT_RELAY',
      'GUEST_SHARE_LIMITER',
      'HYPERDRIVE',
      'PASSWORD_HASHER',
      'PI_DEVICE_RELAY',
      'PUSH_VAPID_KEY',
      'REQUEST_RUNNER',
    ])
    expect(production.AUTH_HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: '9a8c286d8b374a8c83cf05534195a53a',
    })
    expect(production.AUTH_EMAIL_PROVIDER).toEqual({ type: 'text', value: 'resend' })
    expect(production.AUTH_RESEND_API_KEY).toEqual({ type: 'secret' })
    expect(production.HYPERDRIVE).toEqual({ type: 'hyperdrive', id: productionHyperdriveId })
    expect(production.DATABASE_URL).toEqual({ type: 'secret' })
  })

  test('production reaches the Control Plane only over the private VPC service, in both configs', async () => {
    const production = evaluate({ isPreview: false, mode: undefined }).worker.env
    expect(production.CONTROL_PLANE_API).toEqual({
      type: 'vpc-service',
      id: CONTROL_PLANE_VPC_SERVICE_ID,
    })
    expect(production.CONTROL_PLANE_ORIGIN).toEqual({
      type: 'text',
      value: CONTROL_PLANE_PRIVATE_ORIGIN,
    })
    // The transport accepts plain HTTP only for this suffix, and only with the binding.
    expect(new URL(CONTROL_PLANE_PRIVATE_ORIGIN).hostname).toEndWith('.railway.internal')
    expect(JSON.stringify(production)).not.toContain('.up.railway.app')
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as {
      vars: Record<string, string>
      vpc_services?: { binding: string; service_id: string; remote?: boolean }[]
    }
    expect(wrangler.vars.CONTROL_PLANE_ORIGIN).toBe(CONTROL_PLANE_PRIVATE_ORIGIN)
    // Not remote: local sessions and CI builds must never open a tunnel to production.
    expect(wrangler.vpc_services).toEqual([
      { binding: 'CONTROL_PLANE_API', service_id: CONTROL_PLANE_VPC_SERVICE_ID },
    ])
  })

  test('a production build binds the self-hosted auth service under its own names', () => {
    const production = evaluate({ isPreview: false, mode: undefined }).worker.env
    // The auth service reads AUTH_BASE_URL, AUTH_SECRET and AUTH_DATABASE_URL. A Worker that
    // binds anything else cannot construct it, and every account session lookup then fails
    // closed.
    expect(production.AUTH_BASE_URL).toMatchObject({
      type: 'text',
      value: 'https://octy.ink',
    })
    expect(production.AUTH_SECRET).toEqual({ type: 'secret' })
    expect(production.AUTH_DATABASE_URL).toEqual({ type: 'secret' })
  })

  test('production credentials are script-scoped and public origins agree across configs', async () => {
    const { worker } = evaluate({ isPreview: false, mode: undefined })
    expect(worker.name).toBe('octy-web')
    const secrets = Object.entries(worker.env)
      .filter(([, binding]) => binding.type === 'secret')
      .map(([name]) => name)
      .toSorted()
    expect(secrets).toEqual([
      'AUTH_DATABASE_URL',
      'AUTH_RESEND_API_KEY',
      'AUTH_SECRET',
      'CONTROL_PLANE_SIGNING_KEY',
      'DATABASE_URL',
      'PUSH_VAPID_KEY',
    ])
    expect(
      Object.values(worker.env).some((binding) => binding.type === 'secrets-store-secret')
    ).toBe(false)
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as {
      name: string
      workers_dev: boolean
      vars: Record<string, string>
      secrets_store_secrets?: unknown
    }
    expect(wrangler.name).toBe('octy-web')
    expect(wrangler.workers_dev).toBe(false)
    expect(wrangler.secrets_store_secrets).toBeUndefined()
    for (const name of [
      'ADEA_GUEST_ORIGIN',
      'ADEA_GUEST_SHARES',
      'AUTH_BASE_URL',
      'AUTH_TRUSTED_ORIGINS',
      'AUTH_EMAIL_PROVIDER',
      'CONTROL_PLANE_SIGNING_KEY_ID',
      'CONTROL_PLANE_SIGNING_ISSUER',
    ]) {
      expect(worker.env[name]).toEqual({ type: 'text', value: wrangler.vars[name] })
    }
    expect(wrangler.vars.AUTH_BASE_URL).toBe('https://octy.ink')
    expect(wrangler.vars.ADEA_GUEST_SHARES).toBe('enabled')
    expect(wrangler.vars.ADEA_GUEST_ORIGIN).toBe('https://guest.octy.ink')
    // The Sim frame origin is production-only; local dev runs from wrangler.jsonc.
    expect(worker.env.ADEA_SIM_ORIGIN).toEqual({
      type: 'text',
      value: 'https://agent-sim.adea-ai.workers.dev',
    })
    expect(wrangler.vars.ADEA_SIM_ORIGIN).toBeUndefined()
    expect(wrangler.vars.AUTH_TRUSTED_ORIGINS).toBe('https://octy.ink,https://adea.dev')
    expect(wrangler.vars.CONTROL_PLANE_SIGNING_KEY_ID).toBe('octy-web-signer-2026-10-30')
    for (const secret of secrets) expect(wrangler.vars[secret]).toBeUndefined()
  })

  test('the product and guest Custom Domains are declared for production only, in both configs', async () => {
    // `cf deploy --prebuilt` is strict: a live route the source does not declare aborts the deploy
    // (production run 40144533223). Both domains are declared; a Preview never carries them.
    expect(evaluate({ isPreview: false, mode: undefined }).worker.domains).toEqual([
      'octy.ink',
      'guest.octy.ink',
    ])
    expect(evaluate({ isPreview: false, mode: 'production' }).worker.domains).toEqual([
      'octy.ink',
      'guest.octy.ink',
    ])
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, selection)
      for (const context of [
        { isPreview: true, mode: 'preview' },
        { isPreview: false, mode: 'preview' },
      ]) {
        const worker = evaluate(context).worker
        expect(worker.domains).toBeUndefined()
        expect(worker.env.ADEA_GUEST_ORIGIN).toBeUndefined()
      }
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { routes: { pattern: string; custom_domain?: boolean }[] }
    expect(wrangler.routes).toEqual([
      { pattern: 'octy.ink', custom_domain: true },
      { pattern: 'guest.octy.ink', custom_domain: true },
    ])
  })

  test('the live Preview URLs setting is declared for production only, in both configs', async () => {
    // With a route declared, Wrangler's implicit `preview_urls` default is false, but the live Worker
    // has it true (production run 40145978457). The live value is declared; nothing is enabled.
    expect(evaluate({ isPreview: false, mode: undefined }).worker.previewUrls).toBe(true)
    expect(evaluate({ isPreview: false, mode: 'production' }).worker.previewUrls).toBe(true)
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, selection)
      for (const context of [
        { isPreview: true, mode: 'preview' },
        { isPreview: false, mode: 'preview' },
      ])
        expect(evaluate(context).worker.previewUrls).toBeUndefined()
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    const wrangler = JSON.parse(
      text.replace(/^\s*\/\/.*$/gmu, '').replace(/,(\s*[}\]])/gu, '$1')
    ) as { preview_urls?: boolean }
    expect(wrangler.preview_urls).toBe(true)
  })

  test('the pinned cf normalizes metadata but refuses destructive changes before upload', async () => {
    // The live route is read back as { pattern, zone_name, custom_domain, enabled, previews_enabled },
    // but `domains` can only declare { pattern, custom_domain }. cf 1.0.0-beta.14 and later default
    // the local `enabled`/`previews_enabled` and drop a remote `zone_name` the pattern already implies;
    // beta.12 and beta.13 do neither, so strict mode aborted (production run 40145978457).
    // beta.20 also treats an own key set to `undefined` on the remote side as absent: the live
    // `send_email` binding is read back with `destination_address` and `allowed_destination_addresses`
    // as `undefined`, which beta.14 through beta.19 reported as removed keys (`send_email: [ { } ]`,
    // production run 40149890037). That is the first release with the fix, so the pin floor is beta.20.
    // Resolve through the module graph: the install layout decides whether `cf` sits under
    // apps/web/node_modules or is hoisted, so a fixed path is not safe. The package root is two
    // directories above its resolved entry (dist/index.mjs).
    const root = dirname(dirname(Bun.fileURLToPath(import.meta.resolve('cf'))))
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      version: string
    }
    expect(Bun.semver.order(version, '1.0.0-beta.20')).toBeGreaterThanOrEqual(0)
    // Use the actual bundled comparator, not its minified symbol names. The mock returns the same
    // route defaults and omitted optional email fields the live API returns. A fake upload is
    // stopped by the fixture; a real removal or mismatched zone must be rejected before that point.
    const unchanged = await probeCfComparison('unchanged')
    expect(unchanged.calls.some((call) => call.endsWith('/scripts/example-worker/bindings'))).toBe(
      true
    )
    expect(unchanged.calls.some((call) => call.endsWith('/workers/domains/records'))).toBe(true)
    expect(
      unchanged.calls.some((call) => call.startsWith('POST ') && call.endsWith('/versions'))
    ).toBe(true)
    expect(unchanged.output).toContain('FAKE_UPLOAD_REACHED')
    for (const mode of ['removed-binding', 'changed-zone'] as const) {
      const changed = await probeCfComparison(mode)
      expect(changed.code).not.toBe(0)
      expect(changed.output).toContain('Aborting the upload operation because of conflicts')
      expect(
        changed.calls.some((call) => call.startsWith('POST ') && call.endsWith('/versions'))
      ).toBe(false)
    }
    // A deliberately broken comparator must make the same removal reach the fake upload. This
    // proves the negative-control fixture exercises the comparator instead of another early exit.
    const mutated = await probeCfComparison('removed-binding', true)
    expect(mutated.output.match(/CF_COMPARATOR_MUTATION_APPLIED/g)).toHaveLength(1)
    expect(mutated.output).toContain('FAKE_UPLOAD_REACHED')
    expect(
      mutated.calls.some((call) => call.startsWith('POST ') && call.endsWith('/versions'))
    ).toBe(true)
  }, 30_000)

  test('the pinned cf runs on the Node range the production deploy selects', async () => {
    // The shared deploy workflow has no Node input; it runs the runner image's own Node. The product
    // caller selects the image through `runner`. cf declares which Node versions it supports, and the
    // image must provide one of them: ubuntu-24.04 ships Node 22.23. (cf 1.1 also refused the 24.21.0
    // of ubuntu-latest; cf 1.2 takes every version from 22.19.0.)
    const root = dirname(dirname(Bun.fileURLToPath(import.meta.resolve('cf'))))
    const { engines } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      engines: { node: string }
    }
    expect(Bun.semver.satisfies('22.23.0', engines.node)).toBe(true)
    const workflow = Bun.YAML.parse(
      await Bun.file(
        new URL(
          '../../../scripts/fixtures/retired-github-workflows/cloudflare-production.yml',
          import.meta.url
        )
      ).text()
    ) as { jobs: { production: { uses: string; with: { runner?: string; mode: string } } } }
    const { uses, with: inputs } = workflow.jobs.production
    expect(uses).toContain('/.github/workflows/cloudflare-deploy.yml@')
    expect(inputs.mode).toBe('production')
    expect(inputs.runner).toBe('ubuntu-24.04')
  })

  test('no production binding names the retired provider', () => {
    const production = JSON.stringify(evaluate({ isPreview: false, mode: undefined }).worker.env)
    expect(production).not.toMatch(/external-provider/i)
  })

  test('a preview build with no isolated resources is blocked, not deployed as assets only', () => {
    for (const context of [
      { isPreview: true, mode: 'preview' },
      { isPreview: true, mode: undefined },
      { isPreview: true, mode: 'production' },
      // A preview mode without the preview flag is still a preview.
      { isPreview: false, mode: 'preview' },
    ]) {
      expect(() => evaluate(context)).toThrow('Preview deployment blocked')
    }
    // The message names what to select and never a production resource.
    let message = ''
    try {
      previewEnv({})
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('ADEA_PREVIEW_HYPERDRIVE_ID')
    expect(message).not.toContain(productionHyperdriveId)
    expect(message).not.toContain(productionStoreId)
    // Blank values are no selection either.
    expect(() => previewEnv({ ADEA_PREVIEW_HYPERDRIVE_ID: '  ' })).toThrow('blocked')
  })

  test('a preview build never emits a production binding, with or without a selection', () => {
    const env = previewEnv(selection) as unknown as Resolved['worker']['env']
    const text = JSON.stringify(env)
    for (const forbidden of [
      productionHyperdriveId,
      productionAuthHyperdriveId,
      productionStoreId,
      'PRODUCTION',
      'railway',
    ]) {
      expect(text).not.toContain(forbidden)
    }
    expect(Object.keys(env)).not.toContain('CONTROL_PLANE_SIGNING_KEY')
    expect(Object.keys(env)).not.toContain('CONTROL_PLANE_ORIGIN')
    expect(Object.keys(env)).not.toContain('AUTH_EMAIL_PROVIDER')
    expect(Object.keys(env)).not.toContain('AUTH_RESEND_API_KEY')
  })

  test('a preview with an explicit preview selection gets exactly those bindings', () => {
    const env = previewEnv(selection) as unknown as Resolved['worker']['env']
    expect(Object.keys(env).toSorted()).toEqual([
      'ASSETS',
      'AUTH_BASE_URL',
      'AUTH_DATABASE_URL',
      'AUTH_HYPERDRIVE',
      'AUTH_SECRET',
      'AUTH_TRUSTED_ORIGINS',
      'DATABASE_URL',
      'HYPERDRIVE',
    ])
    expect(env.HYPERDRIVE).toEqual({ type: 'hyperdrive', id: selection.ADEA_PREVIEW_HYPERDRIVE_ID })
    expect(env.AUTH_HYPERDRIVE).toEqual({
      type: 'hyperdrive',
      id: selection.ADEA_PREVIEW_AUTH_HYPERDRIVE_ID,
    })
    expect(env.DATABASE_URL).toEqual({
      type: 'secrets-store-secret',
      storeId: selection.ADEA_PREVIEW_SECRETS_STORE_ID,
      secretName: 'ADEA_PREVIEW_DATABASE_URL',
    })
    // The auth database is a dedicated preview record in the selected preview store.
    expect(env.AUTH_DATABASE_URL).toEqual({
      type: 'secrets-store-secret',
      storeId: selection.ADEA_PREVIEW_SECRETS_STORE_ID,
      secretName: 'ADEA_PREVIEW_AUTH_DATABASE_URL',
    })
    const text = JSON.stringify(env)
    expect(text).not.toContain(productionHyperdriveId)
    expect(text).not.toContain(productionStoreId)
  })

  test('a partial preview selection fails the build closed', () => {
    for (const omitted of Object.keys(selection)) {
      const partial: Record<string, string | undefined> = { ...selection, [omitted]: undefined }
      expect(() => previewEnv(partial)).toThrow('all or nothing')
      expect(() => previewEnv({ ...partial, [omitted]: '  ' })).toThrow('all or nothing')
    }
  })

  test('a preview selection naming a production resource fails the build closed', () => {
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_HYPERDRIVE_ID: productionHyperdriveId.toUpperCase(),
      })
    ).toThrow('must be lowercase')
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_HYPERDRIVE_ID: 'abcdefabcdefabcdefabcdefabcdefab',
        ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: 'ABCDEFABCDEFABCDEFABCDEFABCDEFAB',
      })
    ).toThrow('must be lowercase')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_HYPERDRIVE_ID: productionHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: productionHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: productionAuthHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_HYPERDRIVE_ID: productionAuthHyperdriveId })
    ).toThrow('production Hyperdrive')
    expect(() =>
      previewEnv({
        ...selection,
        ADEA_PREVIEW_AUTH_HYPERDRIVE_ID: selection.ADEA_PREVIEW_HYPERDRIVE_ID,
      })
    ).toThrow('separate Hyperdrive configs')
    expect(() =>
      previewEnv({ ...selection, ADEA_PREVIEW_SECRETS_STORE_ID: productionStoreId })
    ).toThrow('production Hyperdrive or Secrets Store')
    for (const key of [
      'ADEA_PREVIEW_DATABASE_URL_SECRET',
      'ADEA_PREVIEW_AUTH_BASE_URL_SECRET',
      'ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME',
      'ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET',
    ]) {
      for (const name of [
        'ADEA_RAILWAY_PRODUCTION_DATABASE_URL',
        'ADEA_RAILWAY_PRODUCTION_AUTH_SECRET',
        'ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL',
        'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL',
        'ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS',
        'ADEA_CONTROL_PLANE_SIGNING_KEY',
        'SOME_OTHER_SECRET',
      ]) {
        expect(() => previewEnv({ ...selection, [key]: name })).toThrow('dedicated preview secret')
      }
    }
  })

  test('the selection is read from the build environment, not baked in', () => {
    const keys = Object.keys(selection)
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      for (const key of keys) delete process.env[key]
      expect(() => evaluate({ isPreview: true, mode: 'preview' })).toThrow('blocked')
      Object.assign(process.env, selection)
      const env = evaluate({ isPreview: true, mode: 'preview' }).worker.env
      expect(env.HYPERDRIVE).toEqual({
        type: 'hyperdrive',
        id: selection.ADEA_PREVIEW_HYPERDRIVE_ID,
      })
    } finally {
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
  })

  test('no switch can turn Octy off or bring the browser workspace back', async () => {
    const text = await readFile(join(import.meta.dir, '../wrangler.jsonc'), 'utf8')
    for (const name of ['ADEA_REMOTE_ENABLED', 'ADEA_WEB_UI_ENABLED']) {
      expect(Object.keys(productionEnv())).not.toContain(name)
      expect(text).not.toContain(name)
    }
  })
})
