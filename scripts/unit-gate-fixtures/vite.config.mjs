import { defineConfig } from 'vite-plus'
import { buildTasks } from './source-scripts/orch-graph.mjs'

export default defineConfig({
  run: { cache: false, tasks: buildTasks(process.cwd(), 'fixture-toolchain') },
})
