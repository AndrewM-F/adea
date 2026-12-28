import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROOF_IMAGES, artifactNames, collectSteps, main, prove } from './package-channel-proof'

test('the proof turns step markers into steps and fails the step that was running', () => {
  const output = '::step install\nok\n::step upgrade\nE: signature check failed\n'
  expect(collectSteps(output, [], false)).toEqual([
    { name: 'install', ok: true },
    { name: 'upgrade', ok: false, detail: output.trim().split('\n').slice(-15).join('\n') },
  ])
  expect(collectSteps('::step install\n::step done\n', [], true)).toEqual([
    { name: 'install', ok: true },
    { name: 'done', ok: true },
  ])
  // A container that never started still records a failed step.
  expect(collectSteps('no such image', [], false)).toEqual([
    { name: 'start', ok: false, detail: 'no such image' },
  ])
})

test('the proof images come from mirrors other than Docker Hub and cover each channel', () => {
  expect(Object.keys(PROOF_IMAGES).toSorted()).toEqual(['apt', 'rpm'])
  for (const image of Object.values(PROOF_IMAGES).flat())
    expect(image.startsWith('docker.io/') || !image.includes('/')).toBe(false)
  expect(PROOF_IMAGES.apt.some((image) => image.includes('debian'))).toBe(true)
  expect(PROOF_IMAGES.apt.some((image) => image.includes('ubuntu'))).toBe(true)
  expect(PROOF_IMAGES.rpm.some((image) => image.includes('fedora'))).toBe(true)
})

test('the fixture release lists each artifact the channel policy reads, once', () => {
  expect(
    artifactNames(
      {
        downloads: [{ artifact: 'Adea-{tag}.zip' }, { artifact: 'Adea-{tag}.deb' }],
        channels: {
          winget: { artifact: 'Adea-{tag}.exe' },
          apt: { artifact: 'Adea-{tag}.deb' },
          pacman: {},
        },
      },
      'v9.0.0'
    )
  ).toEqual(['Adea-v9.0.0.zip', 'Adea-v9.0.0.deb', 'Adea-v9.0.0.exe'])
})

test('the proof refuses a relative output and a feed without both tags', async () => {
  await expect(prove({ channels: ['apt'], out: 'relative' })).rejects.toThrow(
    'Expected an absolute output directory'
  )
  await expect(
    prove({
      channels: ['apt'],
      out: '/nonexistent/out',
      feed: 'https://adea.dev/',
      tags: ['v1.0.0'],
    })
  ).rejects.toThrow('--feed needs --from <tag> and --to <tag>')
  await expect(
    prove({
      channels: ['rpm'],
      out: '/nonexistent/out',
      feed: 'https://adea.dev/',
      tags: ['v1.0.0', 'latest'],
    })
  ).rejects.toThrow('--feed needs --from <tag> and --to <tag>')
})

test('a no-op or downgrade cannot pass as a package upgrade', async () => {
  for (const tags of [
    ['v1.0.0', 'v1.0.0'],
    ['v1.10.0', 'v1.9.1'],
    ['v2.0.0', 'v1.99.99'],
  ]) {
    await expect(
      prove({ channels: ['apt'], out: '/nonexistent/out', feed: '/nonexistent/feed', tags })
    ).rejects.toThrow('--from must be older than --to')
  }
})

test('the proof command line names its channels', async () => {
  const errors: string[] = []
  const error = console.error
  console.error = (...args: unknown[]) => void errors.push(args.join(' '))
  try {
    expect(await main(['pacman', '/tmp/out'])).toBe(2)
    expect(await main(['apt'])).toBe(2)
    expect(errors.at(-1)).toStartWith('Usage: package-channel-proof.ts <apt|rpm|all>')
  } finally {
    console.error = error
  }
})

// The full proof with stand-ins for Docker, GnuPG, dpkg-deb and the release-tools CLI, so the
// planning, staging, signing and container steps run without a daemon or a real key.
const FINGERPRINT = 'A'.repeat(40)
const STUBS: Record<string, string> = {
  docker: `#!/bin/sh
here=$(dirname "$0")
if [ "$1" = info ]; then [ -f "$here/docker-down" ] && exit 1; exit 0; fi
for arg; do
  case "$arg" in
    *:/repo-from:ro|*:/repo-to:ro)
      repo=$(echo "$arg" | sed 's|:/repo-.*:ro$||')
      find "$repo/dists" -type d -perm 0755 | grep -q . || exit 1
      find "$repo/dists" -name Packages -perm 0644 | grep -q . || exit 1 ;;
  esac
done
cat >>"$here/native.sh"
if [ -f "$here/docker-fail" ]; then printf '::step install\\nE: broken\\n'; exit 1; fi
printf '::step install\\n::step done\\n'
`,
  podman: `#!/bin/sh
here=$(dirname "$0")
if [ "$1" = info ]; then [ -f "$here/podman-down" ] && exit 1; exit 0; fi
echo podman >>"$here/runtime-used"
cat >>"$here/native.sh"
printf '::step install\\n::step done\\n'
`,
  gpg: `#!/bin/sh
here=$(dirname "$0")
out=''
prev=''
for arg in "$@"; do
  [ "$prev" = --output ] && out=$arg
  [ "$arg" = --list-keys ] && [ ! -f "$here/gpg-nofpr" ] && echo 'fpr:::::::::${FINGERPRINT}:'
  prev=$arg
done
[ -n "$out" ] && echo key > "$out"
exit 0
`,
  gpgconf: '#!/bin/sh\nexit 0\n',
  'dpkg-deb': `#!/bin/sh
find "$3/DEBIAN" -type d -perm 0755 | grep -q . || exit 1
find "$3/usr/lib/adea-desktop/bin" -name launcher -perm 0755 | grep -q . || exit 1
echo deb > "$4"
`,
  'adea-release': `#!/bin/sh
case "$1" in
  package-channels)
    capture="$(dirname "$0")/capture"
    if [ -d "$capture" ]; then
      cp "$(dirname "$3")"/Adea-*-linux-x64.* "$3" "$capture/" || exit 1
    fi
    mkdir -p "$4/apt" "$4/rpm"
    printf 'URIs: https://packages.adea.dev/apt\\nSigned-By: /usr/share/keyrings/adea.gpg\\n' > "$4/apt/adea-desktop.sources"
    echo 'Name: adea' > "$4/rpm/adea.spec"
    printf 'baseurl=https://packages.adea.dev/rpm\\ngpgkey=https://packages.adea.dev/key.asc\\ngpgcheck=1\\nrepo_gpgcheck=1\\n' > "$4/rpm/adea.repo" ;;
  stage-apt-repository) mkdir -p "$6/dists" && echo index > "$6/dists/Packages" ;;
  *) exit 1 ;;
esac
`,
}

async function withStubs(run: (dir: { bin: string; base: string }) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), 'adea-channel-proof-test-'))
  const bin = join(base, 'bin')
  await mkdir(bin)
  for (const [name, body] of Object.entries(STUBS)) {
    await writeFile(join(bin, name), body)
    await chmod(join(bin, name), 0o755)
  }
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  const log = console.log
  const error = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    await run({ bin, base })
  } finally {
    process.env.PATH = path
    console.log = log
    console.error = error
    await rm(base, { recursive: true, force: true })
  }
}

test('a fixture proof plans, stages and runs every channel and writes proof.json', async () => {
  await withStubs(async ({ bin, base }) => {
    const out = join(base, 'out')
    const releaseCli = join(bin, 'adea-release')
    const previous = process.umask(0o077)
    try {
      expect(await main(['all', out], { releaseCli })).toBe(0)
    } finally {
      process.umask(previous)
    }
    const proof = JSON.parse(await readFile(join(out, 'proof.json'), 'utf8'))
    expect(proof).toMatchObject({ mode: 'fixture', from: 'v9.0.0', to: 'v9.0.1', ok: true })
    expect(proof.results.map((row: { image: string }) => row.image)).toEqual([
      ...PROOF_IMAGES.apt,
      ...PROOF_IMAGES.rpm,
    ])
    // Only the container logs are kept.
    expect((await readdir(join(out, 'work'))).every((entry) => entry.endsWith('.log'))).toBe(true)

    await writeFile(join(bin, 'docker-fail'), '')
    expect(await main(['rpm', join(base, 'failing')], { releaseCli })).toBe(1)
    const failed = JSON.parse(await readFile(join(base, 'failing/proof.json'), 'utf8'))
    expect(failed.ok).toBe(false)
    expect(failed.results[0].steps).toEqual([
      { name: 'install', ok: false, detail: '::step install\nE: broken' },
    ])
  })
})

function archiveMember(stdin: Uint8Array, path: string) {
  const result = Bun.spawnSync(['tar', '-xOf', '-', path], { stdin })
  expect(result.exitCode).toBe(0)
  return result.stdout.toString()
}

function checkFixtureBundles(capture: string, tag: string) {
  const base = join(capture, `Adea-${tag}-linux-x64`)
  const deb = Bun.spawnSync(['dpkg-deb', '--fsys-tarfile', base + '.deb'])
  expect(deb.exitCode).toBe(0)
  const portable = Bun.zstdDecompressSync(readFileSync(base + '.tar.zst'))
  const root = './usr/lib/adea-desktop'
  for (const path of ['bin/launcher', 'Resources/version.json']) {
    expect(archiveMember(deb.stdout, `${root}/${path}`)).toBe(
      archiveMember(portable, `Adea/${path}`)
    )
  }
  expect(JSON.parse(archiveMember(portable, 'Adea/Resources/version.json')).version).toBe(
    tag.slice(1)
  )
  expect(archiveMember(deb.stdout, root + '/Resources/app/.adea-linux-package')).toBe('deb\n')
  expect(archiveMember(deb.stdout, './usr/bin/adea-desktop')).toContain(
    '/usr/lib/adea-desktop/bin/launcher'
  )
  const listing = Bun.spawnSync(['tar', '-tf', '-'], { stdin: portable })
  expect(listing.exitCode).toBe(0)
  expect(listing.stdout.toString()).not.toContain('.adea-linux-package')
}

test.skipIf(process.platform !== 'linux' || !Bun.which('dpkg-deb'))(
  'synthetic archives match the installed layout and reproduce across umasks',
  async () => {
    await withStubs(async ({ bin, base }) => {
      await rm(join(bin, 'dpkg-deb'))
      const capture = join(bin, 'capture')
      await mkdir(capture)
      const build = async (mask: number) => {
        const previous = process.umask(mask)
        try {
          await prove({
            channels: ['apt'],
            out: join(base, String(mask)),
            releaseCli: join(bin, 'adea-release'),
          })
          for (const tag of ['v9.0.0', 'v9.0.1']) checkFixtureBundles(capture, tag)
          const hashes: Record<string, string> = {}
          for (const name of await readdir(capture)) {
            const data = await readFile(join(capture, name))
            hashes[name] = createHash('sha256').update(data).digest('hex')
            if (name.endsWith('.deb'))
              expect(Number(data.toString('ascii', 24, 36))).toBe(946684800)
            if (name.endsWith('.zst'))
              expect(
                Number.parseInt(
                  Buffer.from(Bun.zstdDecompressSync(data)).toString('ascii', 136, 148),
                  8
                )
              ).toBe(946684800)
            await rm(join(capture, name))
          }
          expect(Object.keys(hashes)).toHaveLength(6)
          return hashes
        } finally {
          process.umask(previous)
        }
      }
      expect(await build(0o077)).toEqual(await build(0o022))
    })
  }
)

test('versioned manifest and asset links keep the full feed directory with or without a slash', async () => {
  await withStubs(async ({ bin, base }) => {
    const root = 'https://example.invalid/downloads/adea'
    const tag = 'v1.0.0'
    const name = `Adea-${tag}-linux-x64.tar.zst`
    const requests = spyOn(globalThis, 'fetch')
    try {
      for (const [index, feed] of [root, root + '/'].entries()) {
        requests.mockClear()
        requests
          .mockResolvedValueOnce(Response.json({ tag, channel: 'daily', assets: [{ name }] }))
          .mockResolvedValue(new Response(null, { status: 404 }))
        await expect(
          prove({
            channels: ['rpm'],
            out: join(base, String(index)),
            feed,
            tags: [tag, 'v1.0.1'],
            releaseCli: join(bin, 'adea-release'),
          })
        ).rejects.toThrow('HTTP 404')
        expect(requests.mock.calls.map(([url]) => String(url))).toEqual([
          `${root}/${tag}/release.json`,
          `${root}/${tag}/${name}`,
        ])
      }
    } finally {
      requests.mockRestore()
    }
  })
})

test('a planner error leaves only the diagnostic log in the proof work directory', async () => {
  await withStubs(async ({ bin, base }) => {
    const out = join(base, 'failed-plan')
    const releaseCli = join(bin, 'adea-release')
    await writeFile(
      releaseCli,
      `#!/bin/sh
echo diagnostic > "$(dirname "$3")/planner.log"
mkdir -p "$4/partial"
echo rejected >&2
exit 1
`
    )
    await expect(prove({ channels: ['apt'], out, releaseCli })).rejects.toThrow(
      'package-channels failed: rejected'
    )
    expect(await readdir(join(out, 'work'))).toEqual(['planner.log'])
    expect(await readdir(out)).toEqual(['work'])
  })
})

test('a feed proof checks each asset against its release manifest', async () => {
  await withStubs(async ({ bin, base }) => {
    const feed = join(base, 'feed')
    await mkdir(join(bin, 'capture'))
    const tags = ['v1.0.0', 'v1.0.1']
    for (const tag of tags) {
      await mkdir(join(feed, tag), { recursive: true })
      const assets = []
      for (const name of [`Adea-${tag}-linux-x64.tar.zst`, `Adea-${tag}-linux-x64.deb`]) {
        const bytes = Buffer.alloc(512 * 1024 + 17, name)
        await writeFile(join(feed, tag, name), bytes)
        assets.push({
          name,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      }
      await writeFile(
        join(feed, tag, 'release.json'),
        JSON.stringify({ tag, channel: 'stable', assets })
      )
    }
    const releaseCli = join(bin, 'adea-release')
    const proof = await prove({ channels: ['apt'], out: join(base, 'ok'), feed, tags, releaseCli })
    expect(proof).toMatchObject({ mode: 'release', feed, from: 'v1.0.0', to: 'v1.0.1', ok: true })

    const native = await readFile(join(bin, 'native.sh'), 'utf8')
    expect(native.match(/marker=\$\(cat/g)).toHaveLength(PROOF_IMAGES.apt.length * 2)
    expect(native).toContain('if command -v adea-desktop; then exit 1; fi')
    expect(native).toContain('test ! -e /usr/lib/adea-desktop/Resources/app/.adea-linux-package')
    const saved = JSON.parse(await readFile(join(base, 'ok/proof.json'), 'utf8'))
    expect(saved.inputs.map((row: { tag: string }) => row.tag)).toEqual(tags)
    for (const [index, tag] of tags.entries()) {
      const manifest = JSON.parse(await readFile(join(feed, tag, 'release.json'), 'utf8'))
      expect(saved.inputs[index].assets).toEqual(manifest.assets)
      for (const { name, sha256 } of manifest.assets) {
        const staged = await readFile(join(bin, 'capture', name))
        expect(createHash('sha256').update(staged).digest('hex')).toBe(sha256)
      }
    }
    const path = join(feed, 'v1.0.1', 'release.json')
    const original = await readFile(path, 'utf8')
    const duplicate = JSON.parse(original)
    duplicate.assets.push(duplicate.assets[0])
    await writeFile(path, JSON.stringify(duplicate))
    await expect(
      prove({ channels: ['apt'], out: join(base, 'duplicate'), feed, tags, releaseCli })
    ).rejects.toThrow('is duplicated')
    await writeFile(path, original)

    // A tampered asset, a missing one and a manifest for another tag are each refused.
    const deb = join(feed, 'v1.0.1', 'Adea-v1.0.1-linux-x64.deb')
    const bytes = await readFile(deb)
    bytes[bytes.length - 1] = 0
    await writeFile(deb, bytes)
    await expect(
      prove({ channels: ['apt'], out: join(base, 'tampered'), feed, tags, releaseCli })
    ).rejects.toThrow('Adea-v1.0.1-linux-x64.deb differs from the release manifest')
    expect(await readdir(join(base, 'tampered/work'))).toEqual([])
    expect(await readFile(deb)).toEqual(bytes)
    await rm(deb)
    await expect(
      prove({ channels: ['apt'], out: join(base, 'absent'), feed, tags, releaseCli })
    ).rejects.toThrow('ENOENT')
    await mkdir(deb)
    await expect(
      prove({ channels: ['apt'], out: join(base, 'directory'), feed, tags, releaseCli })
    ).rejects.toThrow('differs from the release manifest')
    await writeFile(
      join(feed, 'v1.0.1', 'release.json'),
      JSON.stringify({ tag: 'v1.0.1', channel: 'stable', assets: [] })
    )
    await expect(
      prove({ channels: ['apt'], out: join(base, 'missing'), feed, tags, releaseCli })
    ).rejects.toThrow('Adea-v1.0.1-linux-x64.tar.zst is not in the v1.0.1 release')
    await writeFile(join(feed, 'v1.0.1', 'release.json'), JSON.stringify({ tag: 'v2.0.0' }))
    await expect(
      prove({ channels: ['apt'], out: join(base, 'other'), feed, tags, releaseCli })
    ).rejects.toThrow('release.json does not describe v1.0.1')
  })
})

test('a cross-channel APT proof (stable -> daily) stages both versions into one suite', async () => {
  await withStubs(async ({ bin, base }) => {
    const feed = join(base, 'feed')
    const tags = ['v1.0.0', 'v1.0.1']
    const channels = ['stable', 'daily']
    for (const [index, tag] of tags.entries()) {
      await mkdir(join(feed, tag), { recursive: true })
      const assets = []
      for (const name of [`Adea-${tag}-linux-x64.tar.zst`, `Adea-${tag}-linux-x64.deb`]) {
        const bytes = Buffer.alloc(64, name)
        await writeFile(join(feed, tag, name), bytes)
        assets.push({
          name,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      }
      await writeFile(
        join(feed, tag, 'release.json'),
        JSON.stringify({ tag, channel: channels[index], assets })
      )
    }
    const releaseCli = join(bin, 'adea-release')
    await writeFile(
      releaseCli,
      `#!/bin/sh
case "$1" in
  package-channels)
    suite=$(sed -n 's/.*"suite":"\\([^"]*\\)".*/\\1/p' "$2")
    channel=$(sed -n 's/.*"channel":"\\([^"]*\\)".*/\\1/p' "$3")
    echo "plan:$suite:$channel" >> "$(dirname "$0")/suites.log"
    [ "$suite" = "$channel" ] || { echo "suite/channel mismatch: $suite != $channel" >&2; exit 1; }
    mkdir -p "$4/apt" "$4/rpm"
    printf 'URIs: https://packages.adea.dev/apt\\nSuites: %s\\nSigned-By: /usr/share/keyrings/adea.gpg\\n' "$suite" > "$4/apt/adea-desktop.sources" ;;
  stage-apt-repository)
    suite=$(sed -n 's/.*"suite":"\\([^"]*\\)".*/\\1/p' "$3")
    echo "stage:$suite" >> "$(dirname "$0")/suites.log"
    mkdir -p "$6/dists/$suite" && echo index > "$6/dists/$suite/Packages" ;;
  *) exit 1 ;;
esac
`
    )
    const proof = await prove({
      channels: ['apt'],
      out: join(base, 'mixed'),
      feed,
      tags,
      releaseCli,
    })
    expect(proof.ok).toBe(true)
    const log = (await readFile(join(bin, 'suites.log'), 'utf8')).trim().split('\n')
    expect(log).toEqual([
      'plan:stable:stable',
      'stage:stable',
      'plan:stable:stable',
      'stage:stable',
    ])
  })
})

test('the proof falls back to Podman when Docker is unavailable and fails if neither runs', async () => {
  await withStubs(async ({ bin, base }) => {
    const releaseCli = join(bin, 'adea-release')
    await expect(
      prove({ channels: ['apt'], out: join(base, 'a'), releaseCli: join(bin, 'absent') })
    ).rejects.toThrow('release-tools planner not installed')
    await writeFile(join(bin, 'gpg-nofpr'), '')
    expect(await main(['apt', join(base, 'b')], { releaseCli })).toBe(1)
    await rm(join(bin, 'gpg-nofpr'))
    await writeFile(join(bin, 'docker-down'), '')
    const viaPodman = await prove({ channels: ['rpm'], out: join(base, 'podman'), releaseCli })
    expect(viaPodman.ok).toBe(true)
    expect((await readFile(join(bin, 'runtime-used'), 'utf8')).trim()).toBe('podman')
    await writeFile(join(bin, 'podman-down'), '')
    await expect(prove({ channels: ['apt'], out: join(base, 'c'), releaseCli })).rejects.toThrow(
      'a running Docker or Podman daemon is required'
    )
  })
})
