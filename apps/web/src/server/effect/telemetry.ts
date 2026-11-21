/**
 * The scene-performance telemetry program (`POST /api/telemetry/scene-performance`).
 *
 * Expected failures are tagged errors, each answered by `sceneTelemetryMapping` with the response the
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
import { Data, Effect } from 'effect'

import { readBoundedJson } from '../bounded-request-body'

class SceneTelemetryOriginRefused extends Data.TaggedError('SceneTelemetryOriginRefused') {}

class SceneTelemetryPayloadTooLarge extends Data.TaggedError('SceneTelemetryPayloadTooLarge') {}

class SceneTelemetryInvalidJson extends Data.TaggedError('SceneTelemetryInvalidJson') {}

class SceneTelemetryInvalidReport extends Data.TaggedError('SceneTelemetryInvalidReport') {}

export type SceneTelemetryError =
  | SceneTelemetryOriginRefused
  | SceneTelemetryPayloadTooLarge
  | SceneTelemetryInvalidJson
  | SceneTelemetryInvalidReport

/** The HTTP answer for each expected failure: the same status and JSON body as before. */
export function sceneTelemetryMapping(error: SceneTelemetryError): Response {
  if (error instanceof SceneTelemetryOriginRefused)
    return Response.json({ error: 'origin_not_allowed' }, { status: 403 })
  if (error instanceof SceneTelemetryPayloadTooLarge)
    return Response.json({ error: 'payload_too_large' }, { status: 413 })
  if (error instanceof SceneTelemetryInvalidJson)
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  return Response.json({ error: 'invalid_report' }, { status: 422 })
}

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
      return yield* new SceneTelemetryOriginRefused()

    const read = yield* Effect.promise(() => readBoundedJson(request, MAX_SCENE_TELEMETRY_BYTES))
    if (!read.ok)
      return yield* read.reason === 'too_large'
        ? new SceneTelemetryPayloadTooLarge()
        : new SceneTelemetryInvalidJson()

    const report = parseScenePerformanceReport(read.value)
    if (!report) return yield* new SceneTelemetryInvalidReport()

    // Only the validated, size-bounded envelope is logged (it is this endpoint's sink), never the raw body.
    yield* Effect.sync(() =>
      console.info(
        `${SCENE_TELEMETRY_LOG_PREFIX}${JSON.stringify(
          createSceneTelemetryEnvelope(report, new Date(), deployment)
        )}`
      )
    )
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
  })
}
