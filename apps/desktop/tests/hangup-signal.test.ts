import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

const hangupSignal = join(import.meta.dir, '../shell/src/hangup-signal.ts')

// The packaged shell runs in a worker, where Bun delivers no signal, while Electrobun hears SIGTERM
// natively. The main thread stands in for Electrobun here.
const WORKER = `
  process.on('SIGHUP', () => console.log('worker heard it'))
  const { quitOnHangup } = await import(${JSON.stringify(hangupSignal)})
  quitOnHangup('linux')
  postMessage('ready')
  setInterval(() => {}, 1000)`
const MAIN = `
  process.on('SIGTERM', () => { console.log('asked to quit'); process.exit(0) })
  const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}])))
  worker.onmessage = () => console.log('ready')
  worker.onerror = (event) => { console.log(event.message); process.exit(1) }`

async function hangUp(prefix: readonly string[], after: (child: Bun.Subprocess) => void) {
  const child = Bun.spawn([...prefix, process.execPath, '-e', MAIN], {
    stdout: 'pipe',
    stderr: 'ignore',
  })
  try {
    let heard = ''
    for await (const chunk of child.stdout) {
      heard += Buffer.from(chunk).toString()
      if (heard !== 'ready\n') continue
      child.kill('SIGHUP')
      after(child)
    }
    await child.exited
    return { heard, signal: child.signalCode }
  } finally {
    child.kill('SIGKILL')
  }
}

describe.skipIf(process.platform !== 'linux')('a hangup', () => {
  test('quits ADEA like a SIGTERM when its terminal closes', async () => {
    expect(await hangUp([], () => undefined)).toEqual({
      heard: 'ready\nasked to quit\n',
      signal: null,
    })
  }, 15_000)

  test('stays ignored for an ADEA started to outlive its terminal', async () => {
    const nohup = ['/bin/sh', '-c', 'trap "" HUP; exec "$@"', 'sh']
    const ended = await hangUp(nohup, (child) => setTimeout(() => child.kill('SIGKILL'), 500))
    expect(ended).toEqual({ heard: 'ready\n', signal: 'SIGKILL' })
  }, 15_000)
})
