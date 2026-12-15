import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Data, Effect } from 'effect'

import { runHostEffect, runHostMain, type HostOperationFailure } from '../tooling/host-effect.ts'
import { scopedHostReader, scopedHostResponse } from '../tooling/host-http.ts'
import { SIM_HOST_BUCKET } from './write-sim-host-wrangler-config.ts'

const API = 'https://api.cloudflare.com/client/v4'
// The export's entry and integrity manifest. Agent Sim publishes the rest of the export beside them.
const REQUIRED_OBJECTS: readonly string[] = ['engine.js', 'integrity.json']

/** One object of an R2 bucket listing. */
interface CloudflareObjectRow {
  readonly key?: string
  readonly size?: number
}

/** The containers this preflight reads out of a Cloudflare answer. */
interface CloudflareListLike {
  readonly enabled?: unknown
  readonly domains?: readonly unknown[]
  readonly objects?: readonly CloudflareObjectRow[]
  readonly result?: CloudflareListLike
}

/** The parts of a Cloudflare API answer this preflight reads. */
interface CloudflareAnswer {
  readonly success?: unknown
  readonly result?: CloudflareListLike
}

class SimHostPreflightError extends Data.TaggedError('SimHostPreflightError')<{
  readonly message: string
}> {}

function required(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = environment[name]?.trim()
  if (!value)
    throw new SimHostPreflightError({
      message: `${name} is required for the read-only Cloudflare preflight`,
    })
  return value
}

function preflightInput(environment: Readonly<Record<string, string | undefined>>) {
  const token = required(environment, 'CLOUDFLARE_API_TOKEN')
  const accountId = required(environment, 'CLOUDFLARE_ACCOUNT_ID')
  const prefix = required(environment, 'SIM_EXPORT_PREFIX')
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new SimHostPreflightError({
      message: 'Cloudflare account ID must be a 32-character hex ID',
    })
  }
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new SimHostPreflightError({
      message: 'SIM_EXPORT_PREFIX must be a non-root slash-separated object prefix',
    })
  }
  return { token, accountId, prefix }
}

function getJson(
  fetchImpl: typeof fetch,
  token: string,
  path: string
): Effect.Effect<CloudflareAnswer, SimHostPreflightError | HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const request = yield* scopedHostResponse((signal) =>
        fetchImpl(`${API}${path}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal,
        })
      )
      const { response } = request
      if (!response.ok)
        return yield* Effect.fail(
          new SimHostPreflightError({
            message: `Cloudflare preflight GET failed (${response.status})`,
          })
        )

      let text = ''
      if (response.body) {
        const reader = yield* scopedHostReader(response.body, request.abort)
        const decoder = new TextDecoder()
        for (;;) {
          const chunk = yield* Effect.promise(() => reader.read())
          if (chunk.done) break
          text += decoder.decode(chunk.value, { stream: true })
        }
        text += decoder.decode()
      }
      const payload = yield* Effect.sync(() => JSON.parse(text) as CloudflareAnswer)
      if (payload?.success !== true)
        return yield* Effect.fail(
          new SimHostPreflightError({ message: 'Cloudflare preflight returned an API error' })
        )
      return payload
    })
  )
}

/**
 * Read-only checks before the frame Worker deploys: the export bucket has no public access, and
 * the export prefix holds a published export.
 */
export function verifySimHostDeploymentPrerequisitesEffect(
  environment: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch = fetch
): Effect.Effect<
  { bucketPrivate: true; exportPublished: true },
  SimHostPreflightError | HostOperationFailure
> {
  return Effect.gen(function* () {
    const { token, accountId, prefix } = yield* Effect.try({
      try: () => preflightInput(environment),
      catch: (cause) =>
        cause instanceof SimHostPreflightError
          ? cause
          : new SimHostPreflightError({ message: 'Invalid Cloudflare preflight configuration' }),
    })

    const bucket = `/accounts/${accountId}/r2/buckets/${SIM_HOST_BUCKET}`
    const [customDomains, managedDomain, ...objects] = yield* Effect.all(
      [
        getJson(fetchImpl, token, `${bucket}/domains/custom`),
        getJson(fetchImpl, token, `${bucket}/domains/managed`),
        ...REQUIRED_OBJECTS.map((name) =>
          getJson(
            fetchImpl,
            token,
            `${bucket}/objects?per_page=1&prefix=${encodeURIComponent(`${prefix}/${name}`)}`
          )
        ),
      ],
      { concurrency: 'unbounded' }
    )

    const domains = customDomains.result?.domains ?? customDomains.result ?? []
    if (!Array.isArray(domains) || domains.length !== 0) {
      return yield* Effect.fail(
        new SimHostPreflightError({
          message: 'The Agent Sim export bucket must have no custom public domain',
        })
      )
    }
    const managed = managedDomain.result?.enabled ?? managedDomain.result?.result?.enabled
    if (managed !== false)
      return yield* Effect.fail(
        new SimHostPreflightError({
          message: 'The Agent Sim export bucket public domain must be disabled',
        })
      )

    for (const [index, name] of REQUIRED_OBJECTS.entries()) {
      const rows = (
        Array.isArray(objects[index].result)
          ? objects[index].result
          : objects[index].result?.objects
      ) as readonly CloudflareObjectRow[] | undefined
      const key = `${prefix}/${name}`
      if (!Array.isArray(rows) || !rows.some((row) => row.key === key && row.size > 0)) {
        return yield* Effect.fail(
          new SimHostPreflightError({ message: `The export prefix has no published ${name}` })
        )
      }
    }
    return { bucketPrivate: true, exportPublished: true } as const
  })
}

/** Native/JavaScript callers keep the Promise contract; the CLI runs the native Effect below. */
export function verifySimHostDeploymentPrerequisites(
  environment: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<{ bucketPrivate: true; exportPublished: true }> {
  return runHostEffect(verifySimHostDeploymentPrerequisitesEffect(environment, fetchImpl), signal)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(
    verifySimHostDeploymentPrerequisitesEffect(process.env).pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          console.log(
            'Read-only preflight passed: the export bucket is private and the export is published.'
          )
        )
      ),
      Effect.asVoid
    )
  )
}
