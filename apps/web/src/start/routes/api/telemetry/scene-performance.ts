import { createFileRoute } from '@tanstack/solid-router'
import { readBoundedJson } from '../../../../server/bounded-request-body'
import { withRequestScope } from '../../../../server/request-scope'
import {
  createSceneTelemetryEnvelope,
  MAX_SCENE_TELEMETRY_BYTES,
  parseScenePerformanceReport,
  SCENE_TELEMETRY_LOG_PREFIX,
} from '@adea-ai/spatial'
async function post(request: Request): Promise<Response> {
  const requestUrl = new URL(request.url)
  const origin = request.headers.get('origin')
  const fetchSite = request.headers.get('sec-fetch-site')
  if (
    (fetchSite && fetchSite !== 'same-origin') ||
    (!fetchSite && origin && origin !== requestUrl.origin)
  ) {
    return Response.json({ error: 'origin_not_allowed' }, { status: 403 })
  }
  // The endpoint is unauthenticated, so the body is read with a hard bound on
  // the bytes actually streamed: a chunked or understated body cannot make the
  // isolate buffer more than the report limit.
  const read = await readBoundedJson(request, MAX_SCENE_TELEMETRY_BYTES)
  if (!read.ok)
    return read.reason === 'too_large'
      ? Response.json({ error: 'payload_too_large' }, { status: 413 })
      : Response.json({ error: 'invalid_json' }, { status: 400 })
  const value = read.value
  const report = parseScenePerformanceReport(value)
  if (!report) return Response.json({ error: 'invalid_report' }, { status: 422 })
  // Only the validated, size-bounded envelope is logged (it is this endpoint's
  // sink), never the raw body.
  console.info(
    `${SCENE_TELEMETRY_LOG_PREFIX}${JSON.stringify(createSceneTelemetryEnvelope(report))}`
  )
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
}
export const Route = createFileRoute('/api/telemetry/scene-performance')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
    },
  },
})
