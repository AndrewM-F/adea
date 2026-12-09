import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'
import { buildTasks, taskCacheSetting } from './scripts/orchestration/orch-graph.mjs'
import { expectedId } from '@adea-ai/app-framework/toolchain-identity'

// Task graph for `vp run`: `build`, `typecheck`, `lint` and `test` over every workspace, generated from the package
// manifests (scripts/orchestration/orch-graph.mjs). The root `package.json` scripts call the aggregates (`orch:build`,
// `orch:typecheck`, `orch:lint`, `orch:test`); each task runs the package's own script, so Bun still runs the tests.
// Names are prefixed because a task may not share a name with a root script.
const root = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  run: {
    cache: taskCacheSetting(),
    tasks: buildTasks(root, expectedId(root)),
  },
})
