import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

function required(environment, name) {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`${name} is required before the frame Worker can deploy`)
  return value
}

export function createSimHostDeploymentConfig(environment) {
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

export async function writeSimHostDeploymentConfig(environment, outputPath = OUTPUT) {
  const config = createSimHostDeploymentConfig(environment)
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  return { outputPath, origin: SIM_HOST_ORIGIN }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await writeSimHostDeploymentConfig(process.env)
  console.log(`Generated frame Worker config at ${result.outputPath}`)
}
