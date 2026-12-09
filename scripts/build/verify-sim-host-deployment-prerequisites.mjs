import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SIM_HOST_BUCKET } from './write-sim-host-wrangler-config.mjs'

const API = 'https://api.cloudflare.com/client/v4'
// The export's entry and integrity manifest. Agent Sim publishes the rest of the export beside them.
const REQUIRED_OBJECTS = ['engine.js', 'integrity.json']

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

/**
 * Read-only checks before the frame Worker deploys: the export bucket has no public access, and
 * the export prefix holds a published export.
 */
export async function verifySimHostDeploymentPrerequisites(environment, fetchImpl = fetch) {
  const token = required(environment, 'CLOUDFLARE_API_TOKEN')
  const accountId = required(environment, 'CLOUDFLARE_ACCOUNT_ID')
  const prefix = required(environment, 'SIM_EXPORT_PREFIX')
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error('Cloudflare account ID must be a 32-character hex ID')
  }
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error('SIM_EXPORT_PREFIX must be a non-root slash-separated object prefix')
  }

  const bucket = `/accounts/${accountId}/r2/buckets/${SIM_HOST_BUCKET}`
  const [customDomains, managedDomain, ...objects] = await Promise.all([
    getJson(fetchImpl, token, `${bucket}/domains/custom`),
    getJson(fetchImpl, token, `${bucket}/domains/managed`),
    ...REQUIRED_OBJECTS.map((name) =>
      getJson(
        fetchImpl,
        token,
        `${bucket}/objects?per_page=1&prefix=${encodeURIComponent(`${prefix}/${name}`)}`
      )
    ),
  ])

  const domains = customDomains.result?.domains ?? customDomains.result ?? []
  if (!Array.isArray(domains) || domains.length !== 0) {
    throw new Error('The Agent Sim export bucket must have no custom public domain')
  }
  const managed = managedDomain.result?.enabled ?? managedDomain.result?.result?.enabled
  if (managed !== false)
    throw new Error('The Agent Sim export bucket public domain must be disabled')

  for (const [index, name] of REQUIRED_OBJECTS.entries()) {
    const rows = Array.isArray(objects[index].result)
      ? objects[index].result
      : objects[index].result?.objects
    const key = `${prefix}/${name}`
    if (!Array.isArray(rows) || !rows.some((row) => row.key === key && row.size > 0)) {
      throw new Error(`The export prefix has no published ${name}`)
    }
  }
  return { bucketPrivate: true, exportPublished: true }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifySimHostDeploymentPrerequisites(process.env)
  console.log(
    'Read-only preflight passed: the export bucket is private and the export is published.'
  )
}
