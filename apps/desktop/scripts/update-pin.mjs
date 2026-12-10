// The shared Renovate runner allowlists this exact path; the implementation stays in TypeScript.
import { runPinCli } from './update-pin.ts'

process.exitCode = await runPinCli(process.argv.slice(2))
