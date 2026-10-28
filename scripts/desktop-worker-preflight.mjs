// Exercises the exact external preload and worker bootstrap with the packaged Bun binary.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const nonce = process.env.ADEA_RELEASE_RENDERER_NONCE
const ack = process.env.ADEA_RELEASE_WORKER_ACK
const permit = process.env.ADEA_RELEASE_WORKER_PERMIT
const workerPid = process.env.ADEA_RELEASE_WORKER_PID
const entry = process.env.ADEA_RELEASE_WORKER_ENTRY
if (!nonce || !ack || !permit || !workerPid || !entry) throw new Error('Missing preflight context')
if (globalThis[Symbol.for('adea.ci.worker-guard')] !== true)
  throw new Error('Worker guard preload did not run')
const worker = new Worker(entry, {})
const response = new Promise((resolve) => {
  worker.addEventListener('message', (event) => resolve(event.data), { once: true })
})
const deadline = Date.now() + 10_000
while (!existsSync(ack) && Date.now() < deadline) await Bun.sleep(20)
if (!existsSync(ack) || readFileSync(ack, 'utf8') !== nonce + '\n')
  throw new Error('Worker guard preflight acknowledgement missing')
if (readFileSync(workerPid, 'utf8') !== `${nonce}\n${process.pid}\n`)
  throw new Error('Worker guard preflight PID identity missing')
writeFileSync(permit, nonce + '\n', { flag: 'wx' })
let timer
const timeout = new Promise((resolve) => {
  timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
})
const result = await Promise.race([response, timeout])
clearTimeout(timer)
worker.terminate()
if (result?.denied !== true || result?.nested !== true)
  throw new Error('Worker guard preflight did not deny sentinel activity')
console.log('worker guard preflight passed')
