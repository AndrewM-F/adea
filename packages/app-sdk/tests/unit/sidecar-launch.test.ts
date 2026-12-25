import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'adea-sidecar-launch-'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

test("the launch relay reads no Bun config or .env from the harness's project", async () => {
  const project = join(root, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./preload.js"]\n')
  writeFileSync(join(project, 'preload.js'), "console.log('project code ran')\n")
  writeFileSync(join(project, '.env'), 'FROM_PROJECT=yes\n')
  const script = join(root, 'sidecar.js')
  const sdk = join(import.meta.dir, '..', '..', 'src', 'sidecar.ts')
  writeFileSync(
    script,
    `import { relayStdioLaunch, serveStdioLaunches } from ${JSON.stringify(sdk)}
if (process.argv.includes('launch')) {
  console.log('env ' + (process.env.FROM_PROJECT ?? 'unset'))
  process.exit(await relayStdioLaunch())
}
const { stdio } = await serveStdioLaunches(() => ({
  command: process.execPath,
  args: ['-e', "console.log('served')"],
}))
console.log(JSON.stringify(stdio))
`
  )
  const sidecar = Bun.spawn([process.execPath, script], {
    cwd: root,
    env: { ...process.env, ADEA_APP_ID: 'test.app', ADEA_APP_DATA_DIR: root },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  try {
    const { value } = await sidecar.stdout.getReader().read()
    const stdio = JSON.parse(new TextDecoder().decode(value)) as {
      command: string
      args: string[]
      env: Record<string, string>
    }
    const relay = Bun.spawn([stdio.command, ...stdio.args], {
      cwd: project,
      env: { PATH: process.env.PATH, ...stdio.env },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    })
    expect(await new Response(relay.stdout).text()).toBe('env unset\nserved\n')
    expect(await relay.exited).toBe(0)
  } finally {
    sidecar.kill()
    await sidecar.exited
  }
})
