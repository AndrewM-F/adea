import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const API = 'https://api.cloudflare.com/client/v4'
const BUCKET = 'adea-sim-rehearsal'
const HYPERDRIVE_CONFIG_NAME = 'adea-sim-rehearsal'
const HYPERDRIVE_CONFIGS = [
  {
    env: 'SIM_REHEARSAL_HYPERDRIVE_ID',
    name: HYPERDRIVE_CONFIG_NAME,
    user: 'sim_host',
  },
  {
    env: 'SIM_REHEARSAL_APP_HYPERDRIVE_ID',
    name: 'adea-sim-rehearsal-app',
    user: 'sim_app_runtime',
  },
  {
    env: 'SIM_REHEARSAL_AUTH_HYPERDRIVE_ID',
    name: 'adea-sim-rehearsal-auth',
    user: 'sim_auth_runtime',
  },
]
const PRODUCTION_HYPERDRIVE_IDS = new Set([
  '5faad934a0a14a29bbb4780ca2f53fa6',
  '9a8c286d8b374a8c83cf05534195a53a',
])
const DATABASE_NAME = 'sim_rehearsal'
const RAILWAY_PROXY_HOST = 'tokaido.proxy.rlwy.net'
const RAILWAY_PROXY_PORT = 23573
const EXPORT_OBJECTS = [
  { key: 'engine.js', size: 1168 },
  { key: 'engine.json', size: 64 },
  { key: 'provenance.json', size: 572 },
]
const EXPORT_MAX_BYTES = 1024 * 1024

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
  const hyperdriveIds = HYPERDRIVE_CONFIGS.map(({ env }) => required(environment, env))
  const prefix = required(environment, 'SIM_REHEARSAL_EXPORT_PREFIX')
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error('Cloudflare account ID must be a 32-character hex ID')
  }
  if (hyperdriveIds.some((id) => !/^[a-f0-9]{32}$/i.test(id))) {
    throw new Error('All three Hyperdrive IDs must be 32-character hex IDs')
  }
  const normalizedIds = hyperdriveIds.map((id) => id.toLowerCase())
  if (new Set(normalizedIds).size !== normalizedIds.length) {
    throw new Error('Sim, app, and auth Hyperdrive IDs must be pairwise distinct')
  }
  if (normalizedIds.some((id) => PRODUCTION_HYPERDRIVE_IDS.has(id))) {
    throw new Error('Rehearsal Hyperdrive IDs must not reuse either production configuration')
  }
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error('SIM_REHEARSAL_EXPORT_PREFIX must be a non-root slash-separated object prefix')
  }

  const account = `/accounts/${accountId}`
  const [databases, customDomains, managedDomain, objects] = await Promise.all([
    Promise.all(
      HYPERDRIVE_CONFIGS.map((_, index) =>
        getJson(fetchImpl, token, `${account}/hyperdrive/configs/${normalizedIds[index]}`)
      )
    ),
    getJson(fetchImpl, token, `${account}/r2/buckets/${BUCKET}/domains/custom`),
    getJson(fetchImpl, token, `${account}/r2/buckets/${BUCKET}/domains/managed`),
    getJson(
      fetchImpl,
      token,
      `${account}/r2/buckets/${BUCKET}/objects?per_page=10&prefix=${encodeURIComponent(`${prefix}/`)}`
    ),
  ])

  for (const [index, { name, user }] of HYPERDRIVE_CONFIGS.entries()) {
    const config = databases[index]?.result
    if (config?.name !== name) {
      throw new Error(`Hyperdrive ${name} must use the matching dedicated config name`)
    }
    if (config.origin?.database !== DATABASE_NAME) {
      throw new Error(`Hyperdrive ${name} must target the sim_rehearsal PostgreSQL database`)
    }
    if (config.origin?.user !== user) {
      throw new Error(`Hyperdrive ${name} must use the dedicated ${user} database role`)
    }
    if (
      config.origin?.host !== RAILWAY_PROXY_HOST ||
      config.origin?.port !== RAILWAY_PROXY_PORT ||
      !['postgres', 'postgresql'].includes(config.origin?.scheme)
    ) {
      throw new Error(`Hyperdrive ${name} must target the existing Railway rehearsal endpoint`)
    }
    if (config.caching?.disabled !== true) {
      throw new Error(`Hyperdrive ${name} query caching must be disabled`)
    }
  }

  const domains = customDomains.result?.domains ?? customDomains.result ?? []
  if (!Array.isArray(domains) || domains.length !== 0) {
    throw new Error('The rehearsal R2 bucket must have no custom public domain')
  }
  const managed = managedDomain.result?.enabled ?? managedDomain.result?.result?.enabled
  if (managed !== false) throw new Error('The rehearsal R2 managed public domain must be disabled')

  const rows = Array.isArray(objects.result) ? objects.result : objects.result?.objects
  const expectedKeys = EXPORT_OBJECTS.map(({ key }) => `${prefix}/${key}`).toSorted()
  if (!Array.isArray(rows) || rows.length !== EXPORT_OBJECTS.length) {
    throw new Error(
      'The rehearsal R2 export prefix must contain exactly the three approved fixture objects'
    )
  }
  const actualKeys = rows.map((row) => row.key).toSorted()
  if (actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error('The rehearsal R2 export prefix contains unexpected or missing objects')
  }
  const totalBytes = rows.reduce((total, row) => total + Number(row.size), 0)
  if (
    rows.some((row) => !Number.isSafeInteger(row.size) || row.size <= 0) ||
    rows.some(
      (row) =>
        !EXPORT_OBJECTS.some(
          (object) => `${prefix}/${object.key}` === row.key && object.size === row.size
        )
    ) ||
    totalBytes > EXPORT_MAX_BYTES
  ) {
    throw new Error(
      'The three rehearsal R2 objects must match the pinned fixture byte sizes and stay within 1 MiB'
    )
  }
  return {
    hyperdrivesVerified: HYPERDRIVE_CONFIGS.map(({ name }) => name),
    bucketPrivate: true,
    exportObjectsVerified: EXPORT_OBJECTS.length,
    exportBytes: totalBytes,
    exportPrefixPopulated: true,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifySimHostDeploymentPrerequisites(process.env)
  console.log(
    'Read-only preflight passed: all three isolated Hyperdrives target sim_rehearsal with distinct roles and caching disabled; R2 is private and contains only the pinned three-object fixture within 1 MiB.'
  )
}
