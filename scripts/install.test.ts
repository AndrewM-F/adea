// Drives the real shell installer against a local GitHub fixture. Nothing is
// fetched from GitHub and no Adea build is installed.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve(import.meta.dir, 'install.sh')
const build = 'linux-x64-Setup.tar.gz'
const root = mkdtempSync(join(tmpdir(), 'adea-install-test-'))
const marker = join(root, 'installed')
let archive: Buffer
let digest: string
let server: Server
let origin: string
let releases: Record<string, unknown>[] = []
let latest = 'v2026.10.28'
let pretty = true
const requests: string[] = []

function release(tag: string, sum = digest) {
  return {
    tag_name: tag,
    name: tag,
    draft: false,
    assets: [
      {
        name: `Adea-${tag}-macos-arm64.dmg`,
        uploader: { login: 'github-actions[bot]' },
        digest: 'sha256:0000',
      },
      { name: `Adea-${tag}-${build}`, uploader: { login: 'github-actions[bot]' }, digest: sum },
    ],
  }
}

beforeAll(async () => {
  // A stand-in for the Electrobun installer: it records which release ran it.
  const payload = join(root, 'payload')
  mkdirSync(payload)
  writeFileSync(join(payload, 'installer'), `#!/bin/sh\nprintf '%s' "$PWD" > "${marker}"\n`)
  chmodSync(join(payload, 'installer'), 0o755)
  writeFileSync(join(payload, 'README.txt'), 'fixture\n')
  execFileSync('tar', [
    '-czf',
    join(root, 'setup.tar.gz'),
    '-C',
    payload,
    'installer',
    'README.txt',
  ])
  archive = readFileSync(join(root, 'setup.tar.gz'))
  digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture')
    requests.push(url.pathname + url.search)
    const send = (body: unknown) => response.end(JSON.stringify(body, null, pretty ? 2 : 0))
    const byTag = url.pathname.match(/^\/api\/releases\/tags\/(.+)$/)
    const download = url.pathname.match(/^\/download\/([^/]+)\/(.+)$/)
    if (url.pathname === '/api/releases/latest')
      return send(releases.find((item) => item.tag_name === latest))
    if (url.pathname === '/api/releases') return send(releases)
    if (byTag) {
      const found = releases.find((item) => item.tag_name === byTag[1])
      if (found) return send(found)
    }
    if (download && download[2] === `Adea-${download[1]}-${build}`) return response.end(archive)
    response.statusCode = 404
    response.end('{"message":"Not Found"}')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  origin = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((done) => server.close(() => done()))
  rmSync(root, { recursive: true, force: true })
})

function install(env: Record<string, string>, machine = 'x86_64') {
  rmSync(marker, { force: true })
  requests.length = 0
  // A fake uname picks the platform, so the test is the same on every host.
  const bin = join(root, `bin-${machine}`)
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'uname'),
    `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo ${machine} ;; esac\n`
  )
  chmodSync(join(bin, 'uname'), 0o755)
  return new Promise<{ code: number | null; output: string }>((done, reject) => {
    const child = spawn('sh', [script], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        TMPDIR: root,
        ADEA_RELEASE_API_URL: `${origin}/api`,
        ADEA_RELEASE_BASE_URL: `${origin}/download`,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => done({ code, output }))
  })
}

describe.skipIf(process.platform === 'win32')('install.sh', () => {
  test('installs the Latest release after checking its digest', async () => {
    releases = [release('v2026.10.29'), release('v2026.10.28')]
    latest = 'v2026.10.28'
    for (const format of [true, false]) {
      pretty = format
      const { code, output } = await install({})
      expect(code, output).toBe(0)
      expect(output).toContain('Installed Adea v2026.10.28')
      expect(requests).toContain(`/download/v2026.10.28/Adea-v2026.10.28-${build}`)
      // The installer ran from the extracted archive, which is removed afterwards.
      expect(readFileSync(marker, 'utf8')).toStartWith(join(root, 'adea-install-'))
    }
    pretty = true
  })

  test('daily follows the newest calendar tag, skipping dev builds and source versions', async () => {
    releases = [
      release('v0.108.0'),
      release('v2026.10.29-dev.812'),
      release('v2026.10.29'),
      release('v2026.10.28'),
    ]
    const { code, output } = await install({ ADEA_CHANNEL: 'daily' })
    expect(code, output).toBe(0)
    expect(output).toContain('Installed Adea v2026.10.29')
  })

  test('an exact version accepts the tag with or without its v', async () => {
    releases = [release('v2026.10.29'), release('v2026.10.28')]
    for (const version of ['v2026.10.28', '2026.10.28']) {
      const { code, output } = await install({ ADEA_VERSION: version })
      expect(code, output).toBe(0)
      expect(output).toContain('Installed Adea v2026.10.28')
    }
    const missing = await install({ ADEA_VERSION: 'v2025.01.01' })
    expect(missing.code).toBe(1)
    expect(missing.output).toContain('there is no Adea release v2025.01.01')
  })

  test('refuses a download whose digest does not match', async () => {
    releases = [release('v2026.10.28', `sha256:${'0'.repeat(64)}`)]
    latest = 'v2026.10.28'
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain(`checksum mismatch for Adea-v2026.10.28-${build}`)
    expect(() => readFileSync(marker)).toThrow()
  })

  test('refuses a release without a published digest', async () => {
    releases = [{ ...release('v2026.10.28'), assets: [{ name: `Adea-v2026.10.28-${build}` }] }]
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain(`has no ${build} build with a published checksum`)
  })

  test('names the platforms without a build', async () => {
    const arm = await install({}, 'aarch64')
    expect(arm.code).toBe(1)
    expect(arm.output).toContain('Adea for Linux is built for x64 only')
    const channel = await install({ ADEA_CHANNEL: 'nightly' })
    expect(channel.code).toBe(1)
    expect(channel.output).toContain('ADEA_CHANNEL must be stable or daily')
  })
})

describe('install.ps1', () => {
  const source = readFileSync(resolve(import.meta.dir, 'install.ps1'), 'utf8')

  test('installs the same Windows build the release publishes', () => {
    expect(source).toContain('$build = "windows-x64-Setup.zip"')
    expect(source).toContain('$asset = "Adea-$tag-$build"')
    expect(source).toContain('.installer\\Adea-Setup.tar.zst')
    expect(source).toContain("'^v\\d{4}\\.\\d+\\.\\d+$'")
    expect(source).toContain('Get-FileHash -Algorithm SHA256')
  })

  test('reads the same settings as install.sh', () => {
    const shell = readFileSync(script, 'utf8')
    for (const name of [
      'ADEA_CHANNEL',
      'ADEA_VERSION',
      'ADEA_RELEASE_API_URL',
      'ADEA_RELEASE_BASE_URL',
    ]) {
      expect(source).toContain(`$env:${name}`)
      expect(shell).toContain(`\${${name}:-`)
    }
  })
})
