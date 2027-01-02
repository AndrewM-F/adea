import { guestSha256Hex } from '@adea-ai/api-client/guest-shares'
import { ControlApiOperations } from '@adea-ai/sdk'
import { Data, Effect } from 'effect'
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'
import { adminCorrelation, readEnvelope } from './control-plane-client'
import {
  CONTROL_PLANE_SERVICE_PRINCIPAL_ID,
  controlPlaneCredential,
} from './control-plane-credential'
import { runEffectPromise } from './effect/promise-boundary'
import { workerBindings } from './worker-bindings'

const PROBE_AUDIENCE = 'https://octy.ink/production-readiness'
const PROJECT = '88944716'
const ENVIRONMENT = 'production/fleet-v2-private-probe'
/** The same check, before Octy Web is deployed and again after it. */
const JOBS: readonly unknown[] = ['production-v2-private-probe', 'production-v2-final-probe']
const CONTROL_ORIGIN = 'http://control-planecontrol-api.railway.internal:8080'
const SHA = /^[0-9a-f]{40}$/
const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/u
const NUMBER = /^[1-9][0-9]{0,14}$/
const RESPONSE_HEADERS = {
  'cache-control': 'private, no-store',
  'cdn-cache-control': 'no-store',
  'cloudflare-cdn-cache-control': 'no-store',
  vary: 'Authorization, X-Adea-Production-Probe',
  'x-content-type-options': 'nosniff',
} as const
type Environment = Readonly<Record<string, string | undefined>>
type Observation = { revision: string; instance: string; authenticated: boolean }
type Dependencies = {
  environment: Environment
  limit?: (request: Request) => Promise<boolean>
  readJwks?: () => Promise<unknown>
  readJob?: (token: string) => Promise<unknown>
  observeControlPlane?: (workspace: string, revision: string) => Promise<Observation>
  now?: () => number
}
class ProbeRefused extends Data.TaggedError('ProbeRefused')<{}> {}
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
function requireProbe(value: unknown): asserts value {
  if (!value) throw new ProbeRefused()
}

async function boundedJson(response: Response, maximum = 65536): Promise<unknown> {
  requireProbe(response.status === 200 && response.body)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      size += item.value.length
      requireProbe(size <= maximum)
      chunks.push(item.value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
}

async function readGitlab(
  path: '/oauth/discovery/keys' | '/api/v4/job',
  token?: string
): Promise<unknown> {
  const response = await fetch(`https://gitlab.com${path}`, {
    headers: token ? { 'JOB-TOKEN': token } : {},
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  })
  return boundedJson(response)
}

async function limitRequest(request: Request): Promise<boolean> {
  const limiter = workerBindings()?.GUEST_SHARE_LIMITER
  if (!limiter) return false
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (address.length > 128 || /[\r\n]/.test(address)) return false
  const digest = await guestSha256Hex(`production-probe:${address}`)
  return (await limiter.limit({ key: digest.slice(0, 32) })).success
}

async function authorize(
  request: Request,
  deps: Dependencies,
  now: number
): Promise<{ jobId: number; pipelineId: number }> {
  const authorization = request.headers.get('authorization') ?? ''
  const jobToken = request.headers.get('x-gitlab-job-token') ?? ''
  requireProbe(
    authorization.startsWith('Bearer ') &&
      authorization.length <= 16391 &&
      /^[A-Za-z0-9._-]{1,1024}$/.test(jobToken)
  )
  const jwt = authorization.slice(7)
  const source = await (deps.readJwks ?? (() => readGitlab('/oauth/discovery/keys')))()
  requireProbe(
    record(source) &&
      Array.isArray(source.keys) &&
      source.keys.length > 0 &&
      source.keys.length <= 20 &&
      source.keys.every(record)
  )
  const { payload } = await jwtVerify(
    jwt,
    createLocalJWKSet({ keys: source.keys as JSONWebKeySet['keys'] }),
    {
      issuer: 'https://gitlab.com',
      audience: PROBE_AUDIENCE,
      algorithms: ['RS256'],
      maxTokenAge: '2m',
      clockTolerance: 5,
      currentDate: new Date(now),
    }
  )
  // `environment_protected` is not read: GitLab reports it as 'false' for every environment on the
  // free plan. The protected main branch (`ref_protected`) is what limits who can hold this token.
  requireProbe(
    payload.aud === PROBE_AUDIENCE &&
      payload.project_id === PROJECT &&
      payload.job_project_id === PROJECT &&
      payload.pipeline_source === 'parent_pipeline' &&
      payload.ref === 'main' &&
      payload.ref_type === 'branch' &&
      payload.ref_protected === 'true' &&
      payload.environment === ENVIRONMENT &&
      payload.environment_action === 'prepare' &&
      typeof payload.exp === 'number' &&
      typeof payload.nbf === 'number' &&
      typeof payload.sha === 'string' &&
      SHA.test(payload.sha) &&
      typeof payload.job_id === 'string' &&
      NUMBER.test(payload.job_id) &&
      typeof payload.pipeline_id === 'string' &&
      NUMBER.test(payload.pipeline_id)
  )
  const jobId = Number(payload.job_id)
  const pipelineId = Number(payload.pipeline_id)
  requireProbe(Number.isSafeInteger(jobId) && Number.isSafeInteger(pipelineId))
  const job = await (deps.readJob ?? ((token) => readGitlab('/api/v4/job', token)))(jobToken)
  requireProbe(
    record(job) &&
      job.id === jobId &&
      JOBS.includes(job.name) &&
      job.status === 'running' &&
      job.ref === 'main' &&
      job.tag === false &&
      job.allow_failure === false &&
      record(job.pipeline) &&
      job.pipeline.id === pipelineId &&
      job.pipeline.project_id === Number(PROJECT) &&
      job.pipeline.sha === payload.sha
  )
  return { jobId, pipelineId }
}

async function observeControlPlane(
  environment: Environment,
  workspace: string,
  expected: string,
  now: number
): Promise<Observation> {
  const binding = workerBindings()?.CONTROL_PLANE_API
  requireProbe(binding && environment.CONTROL_PLANE_ORIGIN === CONTROL_ORIGIN)
  const ready = async () => {
    const response = await binding.fetch(
      new Request(`${CONTROL_ORIGIN}/ready`, {
        cache: 'no-store',
        headers: { 'cache-control': 'no-store' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
    )
    const value = await boundedJson(response)
    const instance = response.headers.get('x-adea-control-instance')
    requireProbe(
      response.headers.get('cache-control') === 'no-store' &&
        record(value) &&
        value.status === 'ready' &&
        record(value.metadata) &&
        value.metadata.serviceName === 'control-api' &&
        value.metadata.environment === 'production' &&
        value.metadata.commitSha === expected &&
        typeof instance === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(instance)
    )
    return instance
  }
  const instance = await ready()
  const credential = await controlPlaneCredential(
    { scopes: ['system:authenticate'], resolveScope: async () => ({ workspaceId: workspace }) },
    environment,
    now
  )
  const correlation = adminCorrelation(undefined, now)
  const input = ControlApiOperations.verifyAuthentication.requestSchema.parse(
    readEnvelope(credential, correlation, 'authentication.verify', {}, now)
  )
  const response = await binding.fetch(
    new Request(`${CONTROL_ORIGIN}/v1/authentication/verify`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
  )
  requireProbe(
    response.headers.get('cache-control') === 'no-store' &&
      response.headers.get('x-adea-control-revision') === expected &&
      response.headers.get('x-adea-control-instance') === instance
  )
  const data = ControlApiOperations.verifyAuthentication.responseSchema.parse(
    await boundedJson(response)
  )
  requireProbe(
    data.requestId === correlation.requestId &&
      data.correlation.traceId === correlation.traceId &&
      data.data.authenticated === true &&
      data.data.principal.principalId === CONTROL_PLANE_SERVICE_PRINCIPAL_ID &&
      data.data.principal.scopes.length === 1 &&
      data.data.principal.scopes[0] === 'system:authenticate' &&
      data.data.principal.workspaceIds.length === 1 &&
      data.data.principal.workspaceIds[0] === workspace &&
      data.data.principal.projectIds.length === 0 &&
      (await ready()) === instance
  )
  return { revision: expected, instance, authenticated: true }
}

function refused(): Response {
  return new Response(null, { status: 404, headers: RESPONSE_HEADERS })
}

/** A narrowly scoped action on the existing Octy root; no errors or credentials are logged. */
export async function handleProductionProbe(
  request: Request,
  deps: Dependencies
): Promise<Response> {
  const action = Effect.tryPromise({
    try: async () => {
      const url = new URL(request.url)
      requireProbe(
        url.protocol === 'https:' &&
          url.host === 'octy.ink' &&
          url.pathname === '/' &&
          !url.search &&
          request.method === 'GET' &&
          request.headers.get('x-adea-production-probe') === '1'
      )
      requireProbe(await (deps.limit ?? limitRequest)(request))
      const now = deps.now?.() ?? Date.now()
      const identity = await authorize(request, deps, now)
      const workspace = deps.environment.CONTROL_PLANE_PROBE_WORKSPACE_ID ?? ''
      const revision = request.headers.get('x-adea-control-revision') ?? ''
      requireProbe(WORKSPACE.test(workspace) && SHA.test(revision))
      const observe =
        deps.observeControlPlane ?? ((w, r) => observeControlPlane(deps.environment, w, r, now))
      const observed = await observe(workspace, revision)
      requireProbe(
        observed.authenticated === true &&
          observed.revision === revision &&
          typeof observed.instance === 'string' &&
          observed.instance.length > 0
      )
      return Response.json(
        { ready: true, controlRevision: revision, ...identity },
        { headers: RESPONSE_HEADERS }
      )
    },
    catch: () => new ProbeRefused(),
  })
  return runEffectPromise(action.pipe(Effect.catch(() => Effect.succeed(refused()))))
}
