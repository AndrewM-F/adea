import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'
// The hosted Agent Sim frame Worker. It has no database, Hyperdrive or secret: codes, sessions
// and grants are answered by the app Worker's `SimAuthority` entrypoint over a Service Binding.
export const SIM_HOST_WORKER = 'agent-sim'
export const SIM_HOST_ORIGIN = 'https://agent-sim.adea-ai.workers.dev'
export const SIM_HOST_BUCKET = 'adea-agent-sim'
export const SIM_APP_WORKER = 'octy-web'
export const SIM_AUTHORITY_ENTRYPOINT = 'SimAuthority'
export const SIM_PARENT_ORIGIN = 'https://octy.ink'
export const SIM_NATIVE_SHELL_ORIGIN = 'http://127.0.0.1:4789'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const OUTPUT = resolve(ROOT, 'apps/web/sim-host.deploy.wrangler.json')

/** The environment the frame Worker's deployment inputs are read from. */
export type SimHostEnvironment = Readonly<Record<string, string | undefined>>

/** The wrangler configuration the frame Worker deploys with. */
export interface SimHostDeploymentConfig {
  readonly $schema: string
  readonly name: string
  readonly account_id: string
  readonly main: string
  readonly compatibility_date: string
  readonly compatibility_flags: readonly string[]
  readonly no_bundle: boolean
  readonly workers_dev: boolean
  readonly preview_urls: boolean
  readonly r2_buckets: readonly { binding: string; bucket_name: string }[]
  readonly services: readonly { binding: string; service: string; entrypoint: string }[]
  readonly vars: {
    readonly SIM_ORIGIN: string
    readonly SIM_PARENT_ORIGINS: string
    readonly SIM_NATIVE_SHELL_ORIGIN: string
    readonly SIM_EXPORT_PREFIX: string
    readonly SIM_EXPORT_LOCATION: string
  }
  readonly observability: {
    readonly enabled: boolean
    readonly redact_query_string: boolean
    readonly logs: { readonly enabled: boolean; readonly invocation_logs: boolean }
    readonly traces: { readonly enabled: boolean }
  }
}

function required(environment: SimHostEnvironment, name: string): string {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`${name} is required before the frame Worker can deploy`)
  return value
}

export function createSimHostDeploymentConfig(
  environment: SimHostEnvironment
): SimHostDeploymentConfig {
  const accountId = required(environment, 'CLOUDFLARE_ACCOUNT_ID')
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID is malformed')

  const exportPrefix = required(environment, 'SIM_EXPORT_PREFIX')
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(exportPrefix)) {
    throw new Error('SIM_EXPORT_PREFIX must be a non-root slash-separated object prefix')
  }

  return {
    $schema: './node_modules/wrangler/config-schema.json',
    name: SIM_HOST_WORKER,
    account_id: accountId,
    main: 'dist-sim-host/sim-host-deployment.js',
    compatibility_date: '2026-08-01',
    compatibility_flags: ['nodejs_compat'],
    no_bundle: true,
    workers_dev: true,
    preview_urls: false,
    r2_buckets: [{ binding: 'SIM_EXPORT', bucket_name: SIM_HOST_BUCKET }],
    services: [
      { binding: 'SIM_AUTHORITY', service: SIM_APP_WORKER, entrypoint: SIM_AUTHORITY_ENTRYPOINT },
    ],
    vars: {
      SIM_ORIGIN: SIM_HOST_ORIGIN,
      SIM_PARENT_ORIGINS: [SIM_PARENT_ORIGIN, SIM_NATIVE_SHELL_ORIGIN].join(','),
      SIM_NATIVE_SHELL_ORIGIN,
      SIM_EXPORT_PREFIX: exportPrefix,
      SIM_EXPORT_LOCATION: 'agent-sim-export',
    },
    // Console diagnostics only, as for octy-web (docs/privacy.md): no invocation logs or traces.
    observability: {
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    },
  }
}

export function writeSimHostDeploymentConfigEffect(
  environment: SimHostEnvironment,
  outputPath: string = OUTPUT
) {
  return Effect.gen(function* () {
    const config = yield* hostSync(() => createSimHostDeploymentConfig(environment))
    yield* hostNative(() => mkdir(dirname(outputPath), { recursive: true }))
    yield* hostNative(() =>
      writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    )
    return { outputPath, origin: SIM_HOST_ORIGIN }
  })
}
export function writeSimHostDeploymentConfig(
  environment: SimHostEnvironment,
  outputPath: string = OUTPUT,
  signal?: AbortSignal
): Promise<{ outputPath: string; origin: string }> {
  return runHostEffect(writeSimHostDeploymentConfigEffect(environment, outputPath), signal)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(
    writeSimHostDeploymentConfigEffect(process.env).pipe(
      Effect.tap((result) =>
        hostSync(() => console.log(`Generated frame Worker config at ${result.outputPath}`))
      ),
      Effect.asVoid
    )
  )
}
