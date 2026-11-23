import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../server/effect/boundary'
import { runtimeEnvironment } from '../../../../server/effect/runtime-config'
import { sceneTelemetryMapping, sceneTelemetryProgram } from '../../../../server/effect/telemetry'

export const Route = createFileRoute('/api/telemetry/scene-performance')({
  server: {
    handlers: {
      POST: ({ request }) =>
        runWriteRequest(
          sceneTelemetryProgram(request, runtimeEnvironment().DEPLOY_GIT_COMMIT_SHA),
          {
            request,
            mapping: sceneTelemetryMapping(request),
          }
        ),
    },
  },
})
