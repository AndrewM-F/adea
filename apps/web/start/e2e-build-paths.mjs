import { resolve } from 'node:path'

// The browser suite's build (start/build-e2e.mjs) and the server that serves it
// (start/serve-e2e.mjs) agree on these. The Worker name is not the deployed one, and the build has
// no route, so a deploy pointed at it by mistake could never reach octy.ink.
export const E2E_WORKER_NAME = 'adea-web-e2e-local'

export const e2eBuildDirectory = (web) => resolve(web, '.e2e-build/dist')
