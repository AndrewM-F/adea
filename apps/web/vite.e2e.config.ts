import { fileURLToPath } from 'node:url'
import { mergeConfig, type ConfigEnv, type UserConfig } from 'vite'
import { webConfig } from './vite.config'
import { E2E_WORKER_NAME } from './start/e2e-build-paths.mjs'

// The browser suite's build (start/build-e2e.mjs, in development mode with NODE_ENV=development):
// the ordinary app configuration with three differences. Nothing reads an environment variable to
// switch it on.
//  - The workspace stays in the client, as in the desktop build and the dev server. The server
//    build leaves its code out, as for octy.ink (it never renders there), but its Worker admits the
//    root to the workspace instead of sending it to Today (src/lib/workspace-lane.ts).
//  - Vite's development mode keeps the suite's fixture switches (`import.meta.env.DEV`).
//  - The output goes to .e2e-build/dist and its Worker is a local-only one with another name and no
//    route, so it can never be deployed over octy.ink. The production dist/ is never written.
const outDir = fileURLToPath(new URL('./.e2e-build/dist', import.meta.url))

export default (environment: ConfigEnv): UserConfig => {
  if (environment.mode !== 'development')
    throw new Error('the e2e build runs in development mode: use start/build-e2e.mjs')
  return mergeConfig(
    webConfig(environment, {
      localWorkerName: E2E_WORKER_NAME,
      persistState: fileURLToPath(new URL('./.e2e-build/state', import.meta.url)),
    }),
    {
      build: { outDir },
      environments: {
        client: { define: { __ADEA_DESKTOP_COMPONENTS__: 'true' } },
        ssr: { define: { __ADEA_E2E_WORKSPACE_LANE__: 'true' } },
      },
    }
  )
}
