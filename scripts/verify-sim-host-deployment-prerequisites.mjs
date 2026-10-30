import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const API = 'https://api.cloudflare.com/client/v4'
const BUCKET = 'adea-sim-rehearsal'
const HYPERDRIVE_CONFIG_NAME = 'adea-sim-rehearsal'
const DATABASE_NAME = 'sim_rehearsal'
const DATABASE_USER = 'sim_host'
const RAILWAY_PROXY_HOST = 'tokaido.proxy.rlwy.net'
const RAILWAY_PROXY_PORT = 23573

function required(environment, name) {
  const value = environment[name]?.trim()
  if (!value) throw new Error(`${name} is required for the read-only Cloudflare preflight`)
  return value
}

async function getJson(fetchImpl, token, path) {
  const response = await fetchImpl(`${API}${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`Cloudflare preflight GET failed (${response.status})`)
  const payload = await response.json()
  if (payload.success !== true) throw new Error('Cloudflare preflight returned an API error')
  return payload
}

export async function verifySimHostDeploymentPrerequisites(environment, fetchImpl = fetch) {
  const token = required(environment, 'CLOUDFLARE_API_TOKEN')
  const accountId = required(environment, 'CLOUDFLARE_ACCOUNT_ID')
  const hyperdriveId = required(environment, 'SIM_REHEARSAL_HYPERDRIVE_ID')
  const prefix = required(environment, 'SIM_REHEARSAL_EXPORT_PREFIX')
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !/^[a-f0-9]{32}$/i.test(hyperdriveId)) {
    throw new Error('Cloudflare account and Hyperdrive IDs must be 32-character hex IDs')
  }
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error('SIM_REHEARSAL_EXPORT_PREFIX must be a non-root slash-separated object prefix')
  }

  const account = `/accounts/${accountId}`
  const [database, customDomains, managedDomain, objects] = await Promise.all([
    getJson(fetchImpl, token, `${account}/hyperdrive/configs/${hyperdriveId}`),
    getJson(fetchImpl, token, `${account}/r2/buckets/${BUCKET}/domains/custom`),
    getJson(fetchImpl, token, `${account}/r2/buckets/${BUCKET}/domains/managed`),
    getJson(
      fetchImpl,
      token,
      `${account}/r2/buckets/${BUCKET}/objects?per_page=1&prefix=${encodeURIComponent(`${prefix}/`)}`
    ),
  ])

  const config = database.result
  if (config?.name !== HYPERDRIVE_CONFIG_NAME) {
    throw new Error('Hyperdrive config must be named adea-sim-rehearsal')
  }
  if (config.origin?.database !== DATABASE_NAME) {
    throw new Error('Hyperdrive must target the sim_rehearsal PostgreSQL database')
  }
  if (config.origin?.user !== DATABASE_USER) {
    throw new Error('Hyperdrive must use the dedicated least-privilege sim_host database role')
  }
  if (
    config.origin?.host !== RAILWAY_PROXY_HOST ||
    config.origin?.port !== RAILWAY_PROXY_PORT ||
    !['postgres', 'postgresql'].includes(config.origin?.scheme)
  ) {
    throw new Error('Hyperdrive must target the existing Railway rehearsal PostgreSQL endpoint')
  }
  if (config.caching?.disabled !== true) {
    throw new Error('Hyperdrive query caching must be disabled for Sim session and grant checks')
  }

  const domains = customDomains.result?.domains ?? customDomains.result ?? []
  if (!Array.isArray(domains) || domains.length !== 0) {
    throw new Error('The rehearsal R2 bucket must have no custom public domain')
  }
  const managed = managedDomain.result?.enabled ?? managedDomain.result?.result?.enabled
  if (managed !== false) throw new Error('The rehearsal R2 managed public domain must be disabled')

  const rows = Array.isArray(objects.result) ? objects.result : objects.result?.objects
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(
      'The rehearsal R2 export prefix is empty; upload the approved private export first'
    )
  }
  return { hyperdriveVerified: true, bucketPrivate: true, exportPrefixPopulated: true }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifySimHostDeploymentPrerequisites(process.env)
  console.log(
    'Read-only preflight passed: Hyperdrive targets sim_rehearsal through the sim_host role with caching disabled; R2 is private and the export prefix is populated.'
  )
}
