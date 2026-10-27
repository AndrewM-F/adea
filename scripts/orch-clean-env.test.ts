import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { run } from './orch-clean-env.mjs'

const wrapper = fileURLToPath(new URL('./orch-clean-env.mjs', import.meta.url))
const env = {
  ...process.env,
  FORCE_COLOR: 'sentinel',
  VP_RUN_NODE_CLIENT_PATH: 'sentinel',
  KEEP_FIXTURE: 'kept',
}

test('Windows environment names are removed case-insensitively without touching other values', () => {
  const child =
    'process.exit(process.env.force_color || process.env.VP_RUN_NODE_CLIENT_PATH || process.env.KEEP_FIXTURE !== "kept" ? 23 : 0)'
  expect(
    run(
      ['FORCE_COLOR', 'VP_RUN_NODE_CLIENT_PATH', '--', process.execPath, '-e', child],
      {
        ...process.env,
        force_color: 'sentinel',
        VP_RUN_NODE_CLIENT_PATH: 'sentinel',
        KEEP_FIXTURE: 'kept',
      },
      'win32'
    )
  ).toBe(0)
})

test.skipIf(process.platform === 'win32')(
  'a signalled child returns its shell-style signal code',
  () => {
    expect(
      run(
        ['FORCE_COLOR', '--', process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"],
        env
      )
    ).toBe(143)
  }
)

test('direct launcher rejects invalid or missing executables', () => {
  expect(run(['BAD-NAME', '--', process.execPath], env)).toBe(2)
  expect(run(['FORCE_COLOR', '--', 'adea-no-such-executable'], env)).toBe(1)
})

test('native launcher removes only named variables and passes arguments without a shell', () => {
  const child =
    'console.log(JSON.stringify({color:process.env.FORCE_COLOR,client:process.env.VP_RUN_NODE_CLIENT_PATH,keep:process.env.KEEP_FIXTURE,arg:process.argv[1]}))'
  const result = spawnSync(
    'node',
    [
      wrapper,
      'FORCE_COLOR',
      'VP_RUN_NODE_CLIENT_PATH',
      '--',
      process.execPath,
      '-e',
      child,
      'literal;$(not-a-command)',
    ],
    { env, encoding: 'utf8' }
  )
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ keep: 'kept', arg: 'literal;$(not-a-command)' })
})

test('native launcher propagates failure and rejects malformed requests', () => {
  const failed = spawnSync(
    'node',
    [wrapper, 'FORCE_COLOR', '--', process.execPath, '-e', 'process.exit(23)'],
    { env, encoding: 'utf8' }
  )
  expect(failed.status).toBe(23)
  const invalid = spawnSync('node', [wrapper, 'INVALID-NAME', '--', process.execPath], {
    env,
    encoding: 'utf8',
  })
  expect(invalid.status).toBe(2)
  const absent = spawnSync('node', [wrapper, 'FORCE_COLOR', '--', 'adea-no-such-executable'], {
    env,
    encoding: 'utf8',
  })
  expect(absent.status).toBe(1)
})
