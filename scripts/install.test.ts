// Drives the real shell installer against a local copy of the adea.dev release
// layout. Nothing is fetched from adea.dev and no Adea build is installed.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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
// The tags the stable and daily channel pointers name.
let latest = 'v0.111.0'
let daily = 'v0.112.0'
let pretty = true
// The ledger (index.json) the release scripts keep; undefined answers 404.
let ledger: unknown
let manifestOverride: unknown
const requests: string[] = []
// One CLI archive per tag, each holding adea-cli-<tag>-linux-x64/bin/adea.
const cliTags = ['v0.111.0', 'v0.112.0', 'v0.113.0']
const cliArchives = new Map<string, { bytes: Buffer; digest: string }>()
const cliAsset = (tag: string) => `adea-cli-${tag}-linux-x64.tar.gz`

const find = (tag: string) => releases.find((item) => item.tag === tag)

// A release.json, as the release scripts publish it in <tag>/ and copy to channels/.
function release(tag: string, sum = digest) {
  return {
    tag,
    channel: 'stable',
    publishedAt: '2026-10-31T12:00:00Z',
    assets: [
      { name: `Adea-${tag}-macos-arm64.dmg`, size: 1, sha256: 'f'.repeat(64) },
      { name: `Adea-${tag}-${build}`, size: archive.length, sha256: sum },
      ...(cliArchives.has(tag)
        ? [
            {
              name: cliAsset(tag),
              size: cliArchives.get(tag)!.bytes.length,
              sha256: sum === digest ? cliArchives.get(tag)!.digest : sum,
            },
          ]
        : []),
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
  for (const tag of cliTags) {
    const tree = join(root, 'cli', tag, `adea-cli-${tag}-linux-x64`)
    mkdirSync(join(tree, 'bin'), { recursive: true })
    writeFileSync(join(tree, 'bin', 'adea'), `#!/bin/sh\necho ${tag.slice(1)}\n`)
    chmodSync(join(tree, 'bin', 'adea'), 0o755)
    const file = join(root, 'cli', cliAsset(tag))
    execFileSync('tar', ['-czf', file, '-C', join(root, 'cli', tag), `adea-cli-${tag}-linux-x64`])
    const bytes = readFileSync(file)
    cliArchives.set(tag, {
      bytes,
      digest: createHash('sha256').update(bytes).digest('hex'),
    })
  }
  digest = createHash('sha256').update(archive).digest('hex')
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture')
    requests.push(url.pathname + url.search)
    const send = (body: unknown) => response.end(JSON.stringify(body, null, pretty ? 2 : 0))
    const pointer = url.pathname.match(/^\/releases\/channels\/(stable|daily)\.json$/)
    const byTag = url.pathname.match(/^\/releases\/([^/]+)\/release\.json$/)
    const download = url.pathname.match(/^\/releases\/([^/]+)\/(.+)$/)
    if (url.pathname === '/releases/index.json' && ledger !== undefined) return send(ledger)
    if (download && download[2] === `Adea-${download[1]}-macos-arm64.dmg`)
      return response.end(archive)
    if ((pointer || byTag) && manifestOverride !== undefined) return send(manifestOverride)
    if (pointer) {
      const found = find(pointer[1] === 'daily' ? daily : latest)
      if (found) return send(found)
    }
    if (byTag) {
      const found = find(byTag[1]!)
      if (found) return send(found)
    }
    if (download && download[2] === `Adea-${download[1]}-${build}`) return response.end(archive)
    if (download && download[2] === cliAsset(download[1]!) && cliArchives.has(download[1]!))
      return response.end(cliArchives.get(download[1]!)!.bytes)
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

function install(env: Record<string, string>, machine = 'x86_64', path = '', system = 'Linux') {
  rmSync(marker, { force: true })
  requests.length = 0
  // A fake uname picks the platform, so the test is the same on every host.
  const bin = join(root, `bin-${system}-${machine}`)
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'uname'),
    `#!/bin/sh\ncase "$1" in -s) echo ${system} ;; -m) echo ${machine} ;; esac\n`
  )
  chmodSync(join(bin, 'uname'), 0o755)
  return new Promise<{ code: number | null; output: string }>((done, reject) => {
    const child = spawn('sh', [script], {
      env: {
        PATH: `${bin}:${path}${process.env.PATH}`,
        HOME: root,
        TMPDIR: root,
        ADEA_RELEASE_URL: `${origin}/releases/`,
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

// Whether this Mac's processor is Apple silicon, as sysctl reports it under Rosetta too.
function sysctl(apple: boolean) {
  const bin = join(root, `sysctl-${apple}`)
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'sysctl'), apple ? '#!/bin/sh\necho 1\n' : '#!/bin/sh\nexit 1\n')
  chmodSync(join(bin, 'sysctl'), 0o755)
  return `${bin}:`
}

describe.skipIf(process.platform === 'win32')('install.sh', () => {
  test('installs the Latest release after checking its digest', async () => {
    releases = [release('v0.112.0'), release('v0.111.0')]
    latest = 'v0.111.0'
    for (const format of [true, false]) {
      pretty = format
      const { code, output } = await install({})
      expect(code, output).toBe(0)
      expect(output).toContain('Installed Adea Desktop v0.111.0')
      expect(requests).toContain(`/releases/v0.111.0/Adea-v0.111.0-${build}`)
      expect(requests).toContain('/releases/channels/stable.json')
      // The installer ran from the extracted archive, which is removed afterwards.
      expect(readFileSync(marker, 'utf8')).toStartWith(join(root, 'adea-install-'))
    }
    pretty = true
  })

  test('daily follows the daily channel pointer', async () => {
    releases = [release('v0.113.0-dev.3'), release('v0.112.0'), release('v0.111.0')]
    daily = 'v0.112.0'
    const { code, output } = await install({ ADEA_CHANNEL: 'daily' })
    expect(code, output).toBe(0)
    expect(output).toContain('Installed Adea Desktop v0.112.0')
    expect(requests).toContain('/releases/channels/daily.json')
  })

  test('a plain install takes the Daily until the first Stable exists', async () => {
    releases = [release('v0.112.0')]
    latest = 'v0.0.0'
    daily = 'v0.112.0'
    try {
      const { code, output } = await install({})
      expect(code, output).toBe(0)
      expect(output).toContain('There is no Stable release yet, so this installs the newest Daily.')
      expect(output).toContain('Installed Adea Desktop v0.112.0')
      expect(requests).not.toContain('/releases/index.json')
      // Stable asked for by name is never swapped for the Daily.
      const asked = await install({ ADEA_CHANNEL: 'stable' })
      expect(asked.code).toBe(1)
      expect(asked.output).toContain('there is no Stable release yet')
      expect(asked.output).not.toContain('Installed')
      expect(requests).not.toContain('/releases/channels/daily.json')
    } finally {
      latest = 'v0.111.0'
    }
  })

  test('says when a channel has no release yet', async () => {
    releases = []
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain('there is no Stable release yet; set ADEA_VERSION')
  })

  // adea#345: builds were published but no channel pointer was (a build is the channel's only once
  // it passes that channel's gate). The ledger names the newest build; nothing is installed from it.
  test('names the newest published build when a channel has no pointer', async () => {
    releases = [release('v0.144.1')]
    ledger = {
      schema: 1,
      app: 'adea',
      releases: [
        {
          tag: 'v0.143.0',
          kind: 'daily',
          publishedAt: '2026-11-20T10:00:00.000Z',
        },
        {
          tag: 'v0.144.1',
          kind: 'daily',
          publishedAt: '2026-11-29T17:17:55.603Z',
        },
        {
          tag: 'v0.144.0',
          kind: 'daily',
          publishedAt: '2026-11-28T09:00:00.000Z',
        },
      ],
    }
    latest = 'v0.0.0'
    daily = 'v0.0.0'
    try {
      for (const format of [true, false]) {
        pretty = format
        const { code, output } = await install({ ADEA_CHANNEL: 'daily' })
        expect(code).toBe(1)
        expect(output).toContain(
          'there is no Daily release yet; the newest published build is v0.144.1: set ADEA_VERSION=v0.144.1'
        )
        expect(requests).not.toContain(`/releases/v0.144.1/Adea-v0.144.1-${build}`)
      }
      // A ledger that names nothing usable leaves the plain message.
      ledger = {
        schema: 1,
        app: 'adea',
        releases: [{ tag: '../x', publishedAt: '2026-12-01' }],
      }
      const { output } = await install({})
      expect(output).toContain('there is no Stable release yet; set ADEA_VERSION\n')
    } finally {
      pretty = true
      ledger = undefined
      latest = 'v0.111.0'
      daily = 'v0.112.0'
    }
  })

  // adea#345: a past release beside the person's own Adea on macOS shares its bundle id, so it is
  // installed in its own folder, never opened, and run on its own data with ADEA_PROFILE.
  test('a profile installs a second macOS copy in its own folder and does not open it', async () => {
    const tools = join(root, 'mac-tools')
    const opened = join(root, 'opened')
    mkdirSync(tools, { recursive: true })
    writeFileSync(
      join(tools, 'hdiutil'),
      `#!/bin/sh\nif [ "$1" = attach ]; then while [ "$1" != -mountpoint ]; do shift; done; mkdir -p "$2/Adea.app/Contents/MacOS"; fi\n`
    )
    writeFileSync(join(tools, 'ditto'), '#!/bin/sh\ncp -R "$1" "$2"\n')
    writeFileSync(join(tools, 'open'), `#!/bin/sh\nprintf '%s' "$1" > "${opened}"\n`)
    for (const tool of ['hdiutil', 'ditto', 'open']) chmodSync(join(tools, tool), 0o755)
    releases = [
      {
        ...release('v0.144.1'),
        assets: [
          {
            name: 'Adea-v0.144.1-macos-arm64.dmg',
            size: archive.length,
            sha256: digest,
          },
        ],
      },
    ]
    const { code, output } = await install(
      { ADEA_VERSION: 'v0.144.1', ADEA_PROFILE: 'q02' },
      'arm64',
      `${tools}:`,
      'Darwin'
    )
    expect(code, output).toBe(0)
    const target = join(root, 'Applications', 'Adea-q02')
    expect(readdirSync(join(target, 'Adea.app', 'Contents'))).toEqual(['MacOS'])
    expect(output).toContain(
      `ADEA_PROFILE=q02 ADEA_DATA_DIR="$HOME/Library/Application Support/Adea-q02" ADEA_SHELL_PORT=4790 "${target}/Adea.app/Contents/MacOS/launcher"`
    )
    expect(() => readFileSync(opened)).toThrow()
  })

  for (const step of ['ditto', 'mv'])
    test(`a failed ${step} keeps the macOS app that is already installed`, async () => {
      const tools = join(root, `mac-tools-failing-${step}`)
      mkdirSync(tools, { recursive: true })
      const copies = step === 'ditto' ? 1 : 0
      writeFileSync(join(tools, 'hdiutil'), '#!/bin/sh\nexit 0\n')
      writeFileSync(join(tools, 'ditto'), `#!/bin/sh\nmkdir -p "$2"\nexit ${copies}\n`)
      // Only the new copy cannot be moved into place.
      writeFileSync(
        join(tools, 'mv'),
        '#!/bin/sh\ncase "$1" in *.Adea.app.new) exit 1 ;; esac\nexec /bin/mv "$@"\n'
      )
      for (const tool of ['hdiutil', 'ditto', 'mv']) chmodSync(join(tools, tool), 0o755)
      releases = [
        {
          ...release('v0.144.1'),
          assets: [{ name: 'Adea-v0.144.1-macos-arm64.dmg', size: archive.length, sha256: digest }],
        },
      ]
      const target = join(root, `apps-kept-${step}`)
      mkdirSync(join(target, 'Adea.app'), { recursive: true })
      writeFileSync(join(target, 'Adea.app', 'kept'), '')
      const { code, output } = await install(
        { ADEA_VERSION: 'v0.144.1', ADEA_INSTALL_DIR: target },
        'arm64',
        `${tools}:`,
        'Darwin'
      )
      expect(code).toBe(1)
      expect(output).toContain(`Adea.app ${step === 'ditto' ? 'to' : 'in'} ${target}`)
      expect(readdirSync(target)).toEqual(['Adea.app'])
      expect(readdirSync(join(target, 'Adea.app'))).toEqual(['kept'])
    })

  test('an https release may only be redirected to https', async () => {
    const tools = join(root, 'curl-tools')
    const calls = join(root, 'curl-calls')
    mkdirSync(tools, { recursive: true })
    writeFileSync(join(tools, 'curl'), `#!/bin/sh\necho "$*" >> "${calls}"\nprintf 404\n`)
    chmodSync(join(tools, 'curl'), 0o755)
    await install({ ADEA_RELEASE_URL: 'https://releases.invalid' }, 'x86_64', `${tools}:`)
    const lines = readFileSync(calls, 'utf8').trim().split('\n')
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) expect(line).toContain('--proto-redir =https ')
  })

  test('refuses a profile the app would refuse, or off macOS', async () => {
    releases = [release('v0.111.0')]
    for (const [profile, message] of [
      ['Bad_Name', 'ADEA_PROFILE must be 1-32 lowercase letters'],
      ['adea', 'ADEA_PROFILE=adea is reserved'],
      ['d0123456789ab', 'ADEA_PROFILE=d0123456789ab is reserved'],
    ] as const) {
      const { code, output } = await install({ ADEA_PROFILE: profile }, 'arm64', '', 'Darwin')
      expect(code).toBe(1)
      expect(output).toContain(message)
    }
    const linux = await install({ ADEA_PROFILE: 'q02' })
    expect(linux.code).toBe(1)
    expect(linux.output).toContain('ADEA_PROFILE is for macOS only')
    expect(() => readFileSync(marker)).toThrow()
  })

  test('refuses a pointer whose tag could leave the release folder', async () => {
    releases = [{ ...release('v0.111.0'), tag: 'v0.111.0/../../x' }]
    latest = 'v0.111.0/../../x'
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain('the release lookup returned no tag')
    latest = 'v0.111.0'
  })

  test('an exact version accepts the tag with or without its v', async () => {
    releases = [release('v0.112.0'), release('v0.111.0')]
    for (const version of ['v0.111.0', '0.111.0']) {
      const { code, output } = await install({ ADEA_VERSION: version })
      expect(code, output).toBe(0)
      expect(output).toContain('Installed Adea Desktop v0.111.0')
    }
    const missing = await install({ ADEA_VERSION: 'v0.0.1' })
    expect(missing.code).toBe(1)
    expect(missing.output).toContain('there is no Adea release v0.0.1')
  })

  test('rejects an invalid channel manifest and a mismatched explicit release before downloading', async () => {
    releases = [release('v0.111.0'), release('v0.112.0')]
    try {
      manifestOverride = { assets: [] }
      for (const channel of ['stable', 'daily']) {
        const invalid = await install({ ADEA_CHANNEL: channel })
        expect(invalid.code).toBe(1)
        expect(invalid.output).toContain(
          'the release lookup returned no tag; check the release manifest'
        )
        expect(invalid.output).toContain('set ADEA_VERSION to an exact published release')
        expect(requests).not.toContain('/releases/index.json')
        expect(() => readFileSync(marker)).toThrow()
      }
      manifestOverride = release('v0.112.0')
      const mismatch = await install({ ADEA_VERSION: 'v0.111.0' })
      expect(mismatch.code).toBe(1)
      expect(mismatch.output).toContain('release manifest for v0.111.0 names v0.112.0')
      expect(requests).not.toContain(`/releases/v0.112.0/Adea-v0.112.0-${build}`)
      expect(() => readFileSync(marker)).toThrow()
    } finally {
      manifestOverride = undefined
    }
  })

  test('refuses a download whose digest does not match', async () => {
    releases = [release('v0.111.0', '0'.repeat(64))]
    latest = 'v0.111.0'
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain(`checksum mismatch for Adea-v0.111.0-${build}`)
    expect(() => readFileSync(marker)).toThrow()
  })

  test('refuses a release without a published digest', async () => {
    releases = [{ ...release('v0.111.0'), assets: [{ name: `Adea-v0.111.0-${build}` }] }]
    latest = 'v0.111.0'
    const { code, output } = await install({})
    expect(code).toBe(1)
    expect(output).toContain(`has no ${build} build with a published checksum`)
  })

  test('asks for the build of the machine it runs on', async () => {
    releases = [release('v0.111.0')]
    latest = 'v0.111.0'
    const machines = [
      ['Linux', 'aarch64', '', 'linux-arm64', 'linux-arm64-Setup.tar.gz'],
      ['Linux', 'arm64', '', 'linux-arm64', 'linux-arm64-Setup.tar.gz'],
      ['Darwin', 'x86_64', sysctl(false), 'macos-x64', 'macos-x64.dmg'],
      ['Darwin', 'x86_64', sysctl(true), 'macos-arm64', 'macos-arm64.dmg'],
    ] as const
    for (const [system, machine, path, platform, desktop] of machines) {
      const cliRun = await install({ ADEA_INSTALL: 'server' }, machine, path, system)
      expect(cliRun.output).toContain(`release v0.111.0 has no ${platform} Adea Server build`)
      // The fixture release lists the Apple silicon image only, so another build is named as missing.
      if (platform === 'macos-arm64') continue
      const app = await install({}, machine, path, system)
      expect(app.output).toContain(`release v0.111.0 has no ${desktop} build`)
    }
  })

  test('names the platforms without a build', async () => {
    const linux = await install({}, 'riscv64')
    expect(linux.code).toBe(1)
    expect(linux.output).toContain('Adea for Linux is built for x64 and ARM64; there is no riscv64')
    const mac = await install({}, 'ppc', '', 'Darwin')
    expect(mac.code).toBe(1)
    expect(mac.output).toContain('Adea for macOS is built for Apple silicon and Intel')
    const channel = await install({ ADEA_CHANNEL: 'nightly' })
    expect(channel.code).toBe(1)
    expect(channel.output).toContain('ADEA_CHANNEL must be stable or daily')
  })
})

describe.skipIf(process.platform === 'win32')('install.sh ADEA_INSTALL=server', () => {
  const cliHome = join(root, 'cli-home')
  const binDir = join(root, 'cli-bin')
  const cli = (env: Record<string, string> = {}, path = `${binDir}:`) =>
    install(
      { ADEA_INSTALL: 'server', ADEA_CLI_HOME: cliHome, ADEA_BIN_DIR: binDir, ...env },
      'x86_64',
      path
    )
  const linked = () =>
    execFileSync(join(binDir, 'adea'), ['--version'], { encoding: 'utf8' }).trim()

  test('installs the checked Adea Server archive and links adea onto PATH', async () => {
    releases = cliTags.toReversed().map((tag) => release(tag))
    latest = 'v0.111.0'
    const { code, output } = await cli()
    expect(code, output).toBe(0)
    expect(output).toContain('Installed Adea Server v0.111.0')
    expect(output).toContain('adea login')
    expect(requests).toContain(`/releases/v0.111.0/${cliAsset('v0.111.0')}`)
    expect(requests.some((path) => path.includes(build))).toBe(false)
    expect(readlinkSync(join(binDir, 'adea'))).toBe(
      join(cliHome, 'adea-cli-v0.111.0-linux-x64', 'bin', 'adea')
    )
    expect(linked()).toBe('0.111.0')
  })

  test('switches the link to a new release, keeping only the one it replaced', async () => {
    for (const version of ['v0.112.0', 'v0.113.0']) {
      const { code, output } = await cli({ ADEA_VERSION: version })
      expect(code, output).toBe(0)
      expect(linked()).toBe(version.slice(1))
    }
    expect(readdirSync(cliHome).toSorted()).toEqual([
      'adea-cli-v0.112.0-linux-x64',
      'adea-cli-v0.113.0-linux-x64',
    ])
    daily = 'v0.113.0'
    const dailyRun = await cli({ ADEA_CHANNEL: 'daily' })
    expect(dailyRun.code, dailyRun.output).toBe(0)
    expect(linked()).toBe('0.113.0')
  })

  test('still takes cli, the old name for server', async () => {
    const { code, output } = await cli({ ADEA_INSTALL: 'cli', ADEA_VERSION: 'v0.112.0' })
    expect(code, output).toBe(0)
    expect(output).toContain('Installed Adea Server v0.112.0')
    expect(linked()).toBe('0.112.0')
  })

  test('says how to put the link directory on PATH when it is not there', async () => {
    const { code, output } = await cli({}, '')
    expect(code, output).toBe(0)
    expect(output).toContain(`export PATH="${binDir}:$PATH"`)
  })

  test('refuses a mismatched digest and a foreign adea, changing nothing', async () => {
    releases = [release('v0.112.0', '0'.repeat(64))]
    latest = 'v0.112.0'
    const before = readlinkSync(join(binDir, 'adea'))
    const mismatch = await cli()
    expect(mismatch.code).toBe(1)
    expect(mismatch.output).toContain(`checksum mismatch for ${cliAsset('v0.112.0')}`)
    expect(readlinkSync(join(binDir, 'adea'))).toBe(before)
    releases = cliTags.toReversed().map((tag) => release(tag))
    const foreignBin = join(root, 'foreign-bin')
    mkdirSync(foreignBin, { recursive: true })
    writeFileSync(join(foreignBin, 'adea'), 'not ours\n')
    const foreign = await cli({ ADEA_BIN_DIR: foreignBin })
    expect(foreign.code).toBe(1)
    expect(foreign.output).toContain('is not a link this installer made')
    expect(readFileSync(join(foreignBin, 'adea'), 'utf8')).toBe('not ours\n')
  })

  test('an incomplete Stable server asset does not fall back to Daily or a desktop digest', async () => {
    const previous = releases
    const stable = release(latest)
    const serverAsset = stable.assets.find((asset) => asset.name === cliAsset(latest))!
    releases = [
      {
        ...stable,
        assets: [
          { name: serverAsset.name, size: serverAsset.size },
          ...stable.assets.filter((asset) => asset !== serverAsset),
        ],
      },
      release(daily),
    ]
    try {
      const { code, output } = await cli()
      expect(code).toBe(1)
      expect(output).toContain('has no linux-x64 Adea Server build with a published checksum')
      expect(requests).toEqual(['/releases/channels/stable.json'])
    } finally {
      releases = previous
    }
  })

  test('refuses an unknown product and a release without an Adea Server build', async () => {
    const unknown = await install({ ADEA_INSTALL: 'vps' })
    expect(unknown.code).toBe(1)
    expect(unknown.output).toContain('ADEA_INSTALL must be desktop or server')
    releases = [{ ...release('v0.110.0') }]
    latest = 'v0.110.0'
    const missing = await cli()
    expect(missing.code).toBe(1)
    expect(missing.output).toContain('has no linux-x64 Adea Server build with a published checksum')
  })
})

describe('install.ps1', () => {
  const source = readFileSync(resolve(import.meta.dir, 'install.ps1'), 'utf8')

  test('installs the same Windows build the release publishes', () => {
    expect(source).toContain('$build = "windows-x64-Setup.zip"')
    expect(source).toContain('$asset = "Adea-$tag-$build"')
    expect(source).toContain('.installer\\Adea-Setup.tar.zst')
    expect(source).toContain('"$releaseUrl/channels/$channel.json"')
    expect(source).toContain('"$releaseUrl/$version/release.json"')
    // A missing channel pointer names the ledger's newest build, as install.sh does (adea#345).
    expect(source).toContain('"$releaseUrl/index.json"')
    expect(source).toContain('the newest published build is $($newest.tag)')
    // Without a channel choice, the Daily fills in until the first Stable, as in install.sh.
    expect(source).toContain('if ($missingChannel -and -not $env:ADEA_CHANNEL)')
    expect(source).toContain('"$releaseUrl/channels/daily.json"')
    expect(source).toContain('There is no Stable release yet, so this installs the newest Daily.')
    expect(source).toContain("'^[0-9a-f]{64}$'")
    expect(source).not.toContain('api.github.com')
    expect(source).not.toContain('/releases/download')
    expect(source).toContain('Get-FileHash -Algorithm SHA256')
  })

  test('closes the installer window by itself so unattended installs finish', () => {
    const run = source.indexOf('Start-Process -FilePath $setup')
    const autoclose = source.indexOf('$env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"')
    expect(autoclose).toBeGreaterThan(-1)
    expect(autoclose).toBeLessThan(run)
  })

  test('installs the same Windows Adea Server archive the release publishes, onto the user PATH', () => {
    // server is the name; cli, the old one, still works.
    expect(source).toContain('{ $_ -in "server", "cli" }')
    expect(source).toContain('$root = "adea-cli-$tag-windows-x64"')
    expect(source).toContain('$asset = "$root.tar.gz"')
    expect(source).toContain('"$root\\bin\\adea.cmd"')
    // The unpacked CLI must report the release it came from before anything moves.
    expect(source).toContain('"$reported".Trim() -ne $tag.Substring(1)')
    expect(source).toContain('[Environment]::SetEnvironmentVariable("Path"')
    expect(source).toContain('Move-Item -Force $next $shim')
    // $home is PowerShell's read-only automatic variable.
    expect(source).not.toMatch(/\$home\b/i)
  })

  test('reads the same settings as install.sh', () => {
    const shell = readFileSync(script, 'utf8')
    for (const name of [
      'ADEA_INSTALL',
      'ADEA_CLI_HOME',
      'ADEA_CHANNEL',
      'ADEA_VERSION',
      'ADEA_RELEASE_URL',
    ]) {
      expect(source).toContain(`$env:${name}`)
      expect(shell).toContain(`\${${name}:-`)
    }
  })
})
