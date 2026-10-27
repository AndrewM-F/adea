// Loaded only by the isolated installed app in hosted CI, never by normal app startup.
import { installWorkerInterceptor } from './desktop-worker-guard.mjs'
import { fileURLToPath } from 'node:url'
if (
  process.env.CI !== 'true' ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
)
  throw new Error('Renderer preload is CI-only')
installWorkerInterceptor(
  globalThis,
  process.env.ADEA_RELEASE_WORKER_ENTRY,
  fileURLToPath(new URL('./desktop-renderer-worker.mjs', import.meta.url))
)
globalThis[Symbol.for('adea.ci.worker-guard')] = true
