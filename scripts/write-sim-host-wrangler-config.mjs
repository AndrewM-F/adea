import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SIM_REHEARSAL_ORIGIN = 'https://agent-sim-rehearsal.adea-ai.workers.dev'
export const SIM_REHEARSAL_NATIVE_SHELL_ORIGIN = 'http://127.0.0.1:4789'
export const SIM_REHEARSAL_BUCKET = 'adea-sim-rehearsal'
export const SIM_REHEARSAL_WORKER = 'agent-sim-rehearsal'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = resolve(ROOT, 'apps/web/sim-host.deploy.wrangler.json')

function required(environment, name) {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`${name} is required before the rehearsal Worker can deploy`)
  return value
}

function canonicalHttpsOrigin(value, name) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${name} must be a canonical HTTPS origin`)
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== value ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${name} must be a canonical HTTPS origin`)
  }
  if (
    parsed.hostname === 'octy.ink' ||
    parsed.hostname.endsWith('.octy.ink') ||
    parsed.hostname === 'adea.dev' ||
    parsed.hostname.endsWith('.adea.dev')
  ) {
    throw new Error(`${name} must target a non-production embedding origin`)
  }
  return parsed.origin
}

export function createSimHostDeploymentConfig(environment) {
  const accountId = required(environment, 'CLOUDFLARE_ACCOUNT_ID')
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID is malformed')

  const hyperdriveId = required(environment, 'SIM_REHEARSAL_HYPERDRIVE_ID')
  if (!/^[a-f0-9]{32}$/i.test(hyperdriveId)) {
    throw new Error('SIM_REHEARSAL_HYPERDRIVE_ID must be a Cloudflare Hyperdrive ID')
  }

  const parents = required(environment, 'SIM_REHEARSAL_PARENT_ORIGINS')
    .split(',')
    .map((origin) => canonicalHttpsOrigin(origin.trim(), 'SIM_REHEARSAL_PARENT_ORIGINS'))
  if (parents.length !== 1) {
    throw new Error('SIM_REHEARSAL_PARENT_ORIGINS must contain exactly one non-production origin')
  }
  if (new Set(parents).size !== parents.length) {
    throw new Error('SIM_REHEARSAL_PARENT_ORIGINS must not contain duplicates')
  }

  const exportPrefix = required(environment, 'SIM_REHEARSAL_EXPORT_PREFIX')
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(exportPrefix)) {
    throw new Error('SIM_REHEARSAL_EXPORT_PREFIX must be a non-root slash-separated object prefix')
  }

  return {
    $schema: './node_modules/wrangler/config-schema.json',
    name: SIM_REHEARSAL_WORKER,
    account_id: accountId,
    main: 'dist-sim-host/sim-host-deployment.js',
    compatibility_date: '2026-08-01',
    compatibility_flags: ['nodejs_compat'],
    no_bundle: true,
    workers_dev: true,
    preview_urls: false,
    r2_buckets: [{ binding: 'SIM_EXPORT', bucket_name: SIM_REHEARSAL_BUCKET }],
    hyperdrive: [{ binding: 'SIM_DATABASE', id: hyperdriveId }],
    vars: {
      SIM_ORIGIN: SIM_REHEARSAL_ORIGIN,
      SIM_PARENT_ORIGINS: [...parents, SIM_REHEARSAL_NATIVE_SHELL_ORIGIN].join(','),
      SIM_NATIVE_SHELL_ORIGIN: SIM_REHEARSAL_NATIVE_SHELL_ORIGIN,
      SIM_EXPORT_PREFIX: exportPrefix,
      SIM_EXPORT_LOCATION: 'agent-sim-export',
    },
    observability: { enabled: true },
  }
}

export async function writeSimHostDeploymentConfig(environment, outputPath = OUTPUT) {
  const config = createSimHostDeploymentConfig(environment)
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  return { outputPath, origin: SIM_REHEARSAL_ORIGIN }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await writeSimHostDeploymentConfig(process.env)
  console.log(`Generated non-production Worker config at ${result.outputPath}`)
}
