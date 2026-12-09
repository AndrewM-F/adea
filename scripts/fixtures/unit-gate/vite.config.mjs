import { defineConfig } from 'vite-plus'
import { buildTasks } from './source-scripts/orchestration/orch-graph.mjs'

const tasks = buildTasks(process.cwd(), 'fixture-toolchain')
// The real toolchain guard is covered by the framework; this fixture isolates
// the runner's aggregate failure behavior.
tasks['orch:toolchain'].command = 'node toolchain-pass.mjs'

export default defineConfig({ run: { cache: false, tasks } })
