#!/usr/bin/env bun
// Direct repo entrypoint for `bun run desktop:ctl <subcommand>` (same surface as `adea dev`).
import { runDevControlCli } from './dev-control'

const exitCode = await runDevControlCli(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  environment: process.env,
})
process.exit(exitCode)
