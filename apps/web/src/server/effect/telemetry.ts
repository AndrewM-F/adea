/**
 * The scene-performance telemetry program (`POST /api/telemetry/scene-performance`).
 *
 * Expected failures are catalogue tags, each answered by `sceneTelemetryMapping` with the response the
 * Promise handler sent before (status and JSON body). The endpoint is unauthenticated, so the body is
 * read with a hard byte bound; the route runs it with `runWriteRequest` because it writes a log line,
 * which must complete exactly as it did before.
 */
import {
  createSceneTelemetryEnvelope,
  MAX_SCENE_TELEMETRY_BYTES,
  parseScenePerformanceReport,
  SCENE_TELEMETRY_LOG_PREFIX,
} from '@adea-ai/spatial'
import { Clock, Effect } from 'effect'

import { readBoundedJson } from '../bounded-request-body'
import { routeFailureResponse, WorkspaceRouteJsonFailure } from './error-catalogue'

/** The telemetry answers: plain JSON with no CORS headers, outside the workspace API. */
const telemetryFailure = (status: number, error: string) =>
  new WorkspaceRouteJsonFailure({ status, body: { error }, cors: false })

/** The origin is not this site: 403 origin_not_allowed. */
const originRefused = () => telemetryFailure(403, 'origin_not_allowed')
/** The body is over the bound: 413 payload_too_large. */
const payloadTooLarge = () => telemetryFailure(413, 'payload_too_large')
/** The body is not JSON: 400 invalid_json. */
const invalidJson = () => telemetryFailure(400, 'invalid_json')
/** The JSON is not a scene report: 422 invalid_report. */
const invalidReport = () => telemetryFailure(422, 'invalid_report')

export type SceneTelemetryError = WorkspaceRouteJsonFailure

/** The HTTP answer for each expected failure: the same status and JSON body as before. */
export const sceneTelemetryMapping =
  (request: Request) =>
  (error: SceneTelemetryError): Response =>
    routeFailureResponse(error, request)

/**
 * One telemetry report. `deployment` is the deploy commit read at the route boundary, never inside
 * this program.
 */
export function sceneTelemetryProgram(
  request: Request,
  deployment: string | undefined
): Effect.Effect<Response, SceneTelemetryError> {
  return Effect.gen(function* () {
    const requestUrl = new URL(request.url)
    const origin = request.headers.get('origin')
    const fetchSite = request.headers.get('sec-fetch-site')
    if (
      (fetchSite && fetchSite !== 'same-origin') ||
      (!fetchSite && origin && origin !== requestUrl.origin)
    )
      return yield* originRefused()

    const read = yield* Effect.promise(() => readBoundedJson(request, MAX_SCENE_TELEMETRY_BYTES))
    if (!read.ok) return yield* read.reason === 'too_large' ? payloadTooLarge() : invalidJson()

    const report = parseScenePerformanceReport(read.value)
    if (!report) return yield* invalidReport()

    // Only the validated, size-bounded envelope is logged (it is this endpoint's sink), never the raw body.
    // The receive time comes from the Effect clock, so a test can pin it.
    const receivedAt = new Date(yield* Clock.currentTimeMillis)
    yield* Effect.sync(() =>
      console.info(
        `${SCENE_TELEMETRY_LOG_PREFIX}${JSON.stringify(
          createSceneTelemetryEnvelope(report, receivedAt, deployment)
        )}`
      )
    )
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
  })
}
