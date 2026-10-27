// Executed only as the intercepted Electrobun app worker in hosted CI.
import { guardedWorkerStart } from './desktop-worker-guard.mjs'
const entry = await guardedWorkerStart(Bun, process.env)
await import(entry)
