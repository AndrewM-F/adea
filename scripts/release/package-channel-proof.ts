#!/usr/bin/env bun
// Install, upgrade and removal proof for the Linux repository channels (adea#291), run in throwaway
// containers. It plans each version with the installed release-tools planner, builds the channel's
// repository from the plan exactly as a release would (APT with `stage-apt-repository`, DNF with
// the planned spec, rpmbuild and createrepo_c), signs it with a key made for this run only, then
// installs the first version through the package manager with signature checks on, upgrades to the
// second and removes it. It publishes nothing and needs no release key or token.
//
//   bun scripts/release/package-channel-proof.ts <apt|rpm|all> <new-output-dir>
//       [--feed <https base or local directory> --from <tag> --to <tag>] [--ca <pem file>]
//
// Without --feed it builds two tiny synthetic releases (v9.0.0 and v9.0.1) from a fixture payload,
// which proves the generators, signing and manager flows but is not a qualification of a real
// release. With --feed it fetches both tags' exact assets, checks their size and SHA-256 against the
// release manifest and proves those. Every run writes <out>/proof.json (adea-package-channel-proof/v1).
// --ca adds a CA the containers trust (for a TLS-inspecting proxy). Needs a Docker daemon; images come from public mirrors so a Docker Hub rate limit does not block it.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { root } from './package-channels'

const policyDir = join(root, 'apps/desktop/release-policy')
const defaultReleaseCli = join(root, 'apps/desktop/node_modules/.bin/adea-release')
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export const PROOF_IMAGES = {
  apt: [
    'public.ecr.aws/docker/library/debian:bookworm',
    'public.ecr.aws/docker/library/ubuntu:24.04',
  ],
  rpm: ['quay.io/fedora/fedora:41'],
} as const
export type ProofChannel = keyof typeof PROOF_IMAGES

type Asset = { name: string; size: number; sha256: string }
type Manifest = { tag: string; channel: string; publishedAt?: string; assets: Asset[] }
type Release = { tag: string; manifest: string; files: Record<string, string> }
type Step = { name: string; ok: boolean; detail?: string }
export type ProofResult = { channel: ProofChannel; image: string; ok: boolean; steps: Step[] }

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const version = (tag: string) => tag.slice(1)

function sh(program: string, args: string[], options: { cwd?: string; input?: string } = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 1_800_000,
  })
  return {
    ok: !result.error && result.status === 0,
    out: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`,
  }
}
function must(program: string, args: string[], options: { cwd?: string; input?: string } = {}) {
  const result = sh(program, args, options)
  if (!result.ok) throw new Error(`${program} ${args[0]} failed: ${result.out.trim().slice(-800)}`)
  return result.out
}

/** The tiny portable payload (Adea/bin/launcher) the fixture releases repackage. */
async function fixturePayload(work: string, tag: string) {
  const tree = join(work, `payload-${tag}`)
  await mkdir(join(tree, 'Adea/bin'), { recursive: true })
  await mkdir(join(tree, 'Adea/Resources/app'), { recursive: true })
  await writeFile(
    join(tree, 'Adea/bin/launcher'),
    `#!/bin/sh\necho "adea fixture ${version(tag)} \${ADEA_LINUX_PACKAGE_FORMAT:-portable}"\n`
  )
  await chmod(join(tree, 'Adea/bin/launcher'), 0o755)
  await writeFile(join(tree, 'Adea/Resources/app/version'), `${version(tag)}\n`)
  const tarball = join(work, `Adea-${tag}-linux-x64.tar.zst`)
  // Bun compresses, so the host needs no zstd binary.
  must('tar', ['--owner=0', '--group=0', '-cf', `${tarball}.tar`, '-C', tree, 'Adea'])
  await writeFile(tarball, Bun.zstdCompressSync(await readFile(`${tarball}.tar`)))
  await rm(`${tarball}.tar`)
  // The fixture .deb installs the same payload under /opt with /usr/bin/adea, like the release one.
  const deb = join(work, `deb-${tag}`)
  await mkdir(join(deb, 'DEBIAN'), { recursive: true })
  await mkdir(join(deb, 'opt'), { recursive: true })
  await mkdir(join(deb, 'usr/bin'), { recursive: true })
  await cp(join(tree, 'Adea'), join(deb, 'opt/Adea'), { recursive: true })
  await writeFile(
    join(deb, 'usr/bin/adea'),
    '#!/bin/sh\nexport ADEA_LINUX_PACKAGE_FORMAT=deb\nexec /opt/Adea/bin/launcher "$@"\n'
  )
  await chmod(join(deb, 'usr/bin/adea'), 0o755)
  await writeFile(
    join(deb, 'DEBIAN/control'),
    [
      'Package: adea-desktop',
      `Version: ${version(tag)}`,
      'Architecture: amd64',
      'Maintainer: Adea <team@adea.dev>',
      'Description: Adea package-channel proof fixture',
      '',
    ].join('\n')
  )
  const debFile = join(work, `Adea-${tag}-linux-x64.deb`)
  must('dpkg-deb', ['--root-owner-group', '--build', deb, debFile])
  return { tarball, deb: debFile }
}

/** Two synthetic releases with every direct download the planner requires. */
async function fixtureReleases(work: string): Promise<Release[]> {
  const releases: Release[] = []
  for (const tag of ['v9.0.0', 'v9.0.1']) {
    const { tarball, deb } = await fixturePayload(work, tag)
    const files: Record<string, string> = {
      [`Adea-${tag}-linux-x64.tar.zst`]: tarball,
      [`Adea-${tag}-linux-x64.deb`]: deb,
    }
    const assets: Asset[] = []
    for (const [name, path] of Object.entries(files)) {
      const bytes = await readFile(path)
      assets.push({ name, size: bytes.length, sha256: sha256(bytes) })
    }
    // Downloads no Linux channel builds from: listed so the plan is complete, never fetched.
    for (const format of ['macos-arm64.dmg', 'windows-x64-Setup.zip', 'linux-x64.AppImage']) {
      const name = `Adea-${tag}-${format}`
      assets.push({ name, size: 42, sha256: sha256(Buffer.from(`fixture:${name}`)) })
    }
    const manifest = join(work, `release-${tag}.json`)
    await writeFile(manifest, JSON.stringify({ tag, channel: 'daily', assets }))
    releases.push({ tag, manifest, files })
  }
  return releases
}

/** Both tags' exact Linux assets from a feed, checked against each release manifest. */
async function feedReleases(work: string, feed: string, tags: string[]): Promise<Release[]> {
  const read = async (key: string) => {
    if (!feed.startsWith('https://')) return readFile(join(feed, key))
    const response = await fetch(new URL(key, feed))
    if (!response.ok) throw new Error(`feed ${key}: HTTP ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  }
  const releases: Release[] = []
  for (const tag of tags) {
    const raw = await read(`${tag}/release.json`)
    const manifest = JSON.parse(raw.toString('utf8')) as Manifest
    if (manifest.tag !== tag) throw new Error(`release.json does not describe ${tag}`)
    const path = join(work, `release-${tag}.json`)
    await writeFile(path, raw)
    const files: Record<string, string> = {}
    for (const name of [`Adea-${tag}-linux-x64.tar.zst`, `Adea-${tag}-linux-x64.deb`]) {
      const asset = manifest.assets.find((row) => row.name === name)
      if (!asset) throw new Error(`${name} is not in the ${tag} release`)
      const bytes = await read(`${tag}/${name}`)
      if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256)
        throw new Error(`${name} differs from the release manifest`)
      files[name] = join(work, name)
      await writeFile(files[name]!, bytes)
    }
    releases.push({ tag, manifest: path, files })
  }
  return releases
}

const plans = new Map<string, Promise<{ out: string; track: string }>>()
/** Plans one release once per run with the installed planner; the APT suite follows its track. */
const plan = (work: string, release: Release, releaseCli: string) => {
  const key = join(work, release.tag)
  if (!plans.has(key)) plans.set(key, planOnce(work, release, releaseCli))
  return plans.get(key)!
}
async function planOnce(work: string, release: Release, releaseCli: string) {
  const manifest = JSON.parse(await readFile(release.manifest, 'utf8')) as Manifest
  const policy = JSON.parse(await readFile(join(policyDir, 'package-channels.json'), 'utf8'))
  const track = manifest.channel === 'stable' ? 'stable' : 'daily'
  policy.channels.apt = { ...policy.channels.apt, suite: track }
  // The proof key stands in for the pinned packaging key; no real fingerprint is involved.
  if (policy.channels.pacman && !policy.channels.pacman.keyFingerprint)
    policy.channels.pacman.keyFingerprint = '0'.repeat(40)
  const policyPath = join(work, `policy-${release.tag}.json`)
  await writeFile(policyPath, JSON.stringify(policy))
  const out = join(work, `plan-${release.tag}`)
  must(releaseCli, ['package-channels', policyPath, release.manifest, out])
  return { out, track }
}

/** A key made for this run only, in its own GnuPG home. Returns the home and its fingerprint. */
function proofKey(home: string) {
  must('gpg', [
    '--batch',
    '--homedir',
    home,
    '--passphrase',
    '',
    '--quick-generate-key',
    'Adea package-channel proof (throwaway) <proof@invalid>',
    'rsa3072',
    'sign',
    '1d',
  ])
  const listing = must('gpg', ['--batch', '--homedir', home, '--with-colons', '--list-keys'])
  const fingerprint = /^fpr:+([A-F0-9]{40}):/m.exec(listing)?.[1]
  if (!fingerprint) throw new Error('could not read the proof key fingerprint')
  return fingerprint
}

/** Runs one shell script in a fresh container with the given host directories mounted. */
// An extra CA (a TLS-inspecting proxy's) is trusted inside the container before the script runs.
const trustCa = `
exec 2>&1
if [ -f /proof-ca.crt ]; then
  if [ -d /etc/pki/ca-trust/source/anchors ]; then
    cp /proof-ca.crt /etc/pki/ca-trust/source/anchors/ && update-ca-trust
  else
    mkdir -p /etc/ssl/certs && cat /proof-ca.crt >> /etc/ssl/certs/ca-certificates.crt
  fi
fi
`
function inContainer(
  image: string,
  mounts: Record<string, string>,
  script: string,
  ca: string | undefined
) {
  const args = ['run', '--rm', '-i', '--network', 'host']
  for (const [host, target] of Object.entries(mounts)) args.push('-v', `${host}:${target}:ro`)
  if (ca) args.push('-v', `${ca}:/proof-ca.crt:ro`)
  return sh('docker', [...args, image, 'bash', '-euo', 'pipefail', '-s'], {
    input: `${trustCa}${script}`,
  })
}

// A fixture launcher prints its version and package format. A real release is a desktop app that
// cannot start in a container, so there the proof checks the installed launcher instead.
const assertRun = (step: string, expected: string, fixture: boolean) =>
  fixture
    ? `out=$(adea) && echo "$out" && case "$out" in *'${expected}'*) ;; *) echo "${step}: unexpected output" >&2; exit 1;; esac`
    : `test -x "$(command -v adea)"`

async function proveApt(
  work: string,
  releases: Release[],
  key: { home: string; fpr: string },
  fixture: boolean,
  ca: string | undefined,
  releaseCli: string
) {
  const results: ProofResult[] = []
  const repos: string[] = []
  let sources = ''
  for (const release of releases) {
    const { out, track } = await plan(work, release, releaseCli)
    sources = await readFile(join(out, 'apt/adea-desktop.sources'), 'utf8')
    const aptPolicy = JSON.parse(await readFile(join(policyDir, 'apt-repository.json'), 'utf8'))
    const debName = `Adea-${release.tag}-linux-x64.deb`
    const policyPath = join(work, `apt-policy-${release.tag}.json`)
    await writeFile(policyPath, JSON.stringify({ ...aptPolicy, assetName: debName, suite: track }))
    const repo = join(work, `apt-repo-${release.tag}`)
    must(releaseCli, [
      'stage-apt-repository',
      release.tag,
      policyPath,
      release.manifest,
      release.files[debName]!,
      repo,
      key.home,
      key.fpr,
    ])
    await chmod(repo, 0o755)
    repos.push(repo)
  }
  const keyring = join(work, 'apt-keyring.gpg')
  must('gpg', ['--batch', '--homedir', key.home, '--output', keyring, '--export', key.fpr])
  // The rendered .sources file as users get it, with only the repository URI pointed at the mount.
  const uri = /^URIs:\s*(\S+)/m.exec(sources)?.[1]
  const signedBy = /^Signed-By:\s*(\S+)/m.exec(sources)?.[1]
  if (!uri || !signedBy) throw new Error('the planned APT sources file has no URIs or Signed-By')
  const local = sources.replace(uri, 'file:/repo/')
  await writeFile(join(work, 'adea-desktop.sources'), local)
  const [from, to] = releases.map((release) => version(release.tag))
  for (const image of PROOF_IMAGES.apt) {
    const steps: Step[] = []
    const run = inContainer(
      image,
      { [repos[0]!]: '/repo-from', [repos[1]!]: '/repo-to', [work]: '/work' },
      `
export DEBIAN_FRONTEND=noninteractive
step() { echo "::step $1"; }
mkdir -p "$(dirname '${signedBy}')"
cp /work/apt-keyring.gpg '${signedBy}'
cp /work/adea-desktop.sources /etc/apt/sources.list.d/adea-desktop.sources
step refuse-unsigned
cp -a /repo-from /repo-unsigned && rm /repo-unsigned/dists/*/InRelease /repo-unsigned/dists/*/Release.gpg
ln -s /repo-unsigned /repo
if out=$(apt-get update -o APT::Update::Error-Mode=any 2>&1); then echo "$out"; echo 'an unsigned repository was accepted' >&2; exit 1; fi
echo "$out"; echo "$out" | grep -q 'is not signed'
rm /repo
ln -s /repo-from /repo
step update; apt-get update -o APT::Update::Error-Mode=any
step install; apt-get install -y adea-desktop
test "$(dpkg-query -W -f='\${Version}' adea-desktop)" = '${from}'
step launch-from; ${assertRun('launch-from', from, fixture)}
rm /repo && ln -s /repo-to /repo
step upgrade; apt-get update -o APT::Update::Error-Mode=any && apt-get upgrade -y
test "$(dpkg-query -W -f='\${Version}' adea-desktop)" = '${to}'
step launch-to; ${assertRun('launch-to', to, fixture)}
step remove; apt-get remove -y adea-desktop
! dpkg-query -W -f='\${Status}' adea-desktop 2>/dev/null | grep -q 'install ok installed'
! command -v adea
step done
`,
      ca
    )
    collectSteps(run.out, steps, run.ok)
    results.push({ channel: 'apt', image, ok: run.ok, steps })
    await writeFile(join(work, `apt-${image.replace(/[^A-Za-z0-9.-]+/g, '_')}.log`), run.out)
  }
  return results
}

async function proveRpm(
  work: string,
  releases: Release[],
  key: { home: string; fpr: string },
  fixture: boolean,
  ca: string | undefined,
  releaseCli: string
) {
  const build = join(work, 'rpm-build')
  await mkdir(join(build, 'SOURCES'), { recursive: true })
  await mkdir(join(build, 'SPECS'), { recursive: true })
  let repoFile = ''
  for (const release of releases) {
    const { out } = await plan(work, release, releaseCli)
    const tarball = `Adea-${release.tag}-linux-x64.tar.zst`
    await cp(release.files[tarball]!, join(build, 'SOURCES', tarball))
    await cp(join(out, 'rpm/adea.spec'), join(build, 'SPECS', `adea-${release.tag}.spec`))
    repoFile = await readFile(join(out, 'rpm/adea.repo'), 'utf8')
  }
  const armored = join(work, 'rpm-key.asc')
  must('gpg', [
    '--batch',
    '--homedir',
    key.home,
    '--armor',
    '--output',
    armored,
    '--export',
    key.fpr,
  ])
  const secret = join(work, 'rpm-key.secret.asc')
  must('gpg', [
    '--batch',
    '--homedir',
    key.home,
    '--pinentry-mode',
    'loopback',
    '--passphrase',
    '',
    '--armor',
    '--output',
    secret,
    '--export-secret-keys',
    key.fpr,
  ])
  const baseurl = /^baseurl=(\S+)/m.exec(repoFile)?.[1]
  const gpgkey = /^gpgkey=(\S+)/m.exec(repoFile)?.[1]
  if (
    !baseurl ||
    !gpgkey ||
    !/^gpgcheck=1$/m.test(repoFile) ||
    !/^repo_gpgcheck=1$/m.test(repoFile)
  )
    throw new Error('the planned .repo file must check package and repository signatures')
  // The rendered .repo file as users get it, with only its URLs pointed at the mounted repository.
  await writeFile(
    join(work, 'adea.repo'),
    repoFile.replace(baseurl, 'file:///repo/').replace(gpgkey, 'file:///work/rpm-key.asc')
  )
  const [from, to] = releases.map((release) => version(release.tag))
  const results: ProofResult[] = []
  for (const image of PROOF_IMAGES.rpm) {
    const steps: Step[] = []
    const run = inContainer(
      image,
      { [work]: '/work' },
      `
step() { echo "::step $1"; }
step tools; dnf -y -q install rpm-build rpm-sign createrepo_c gnupg2 zstd tar >/dev/null
export GNUPGHOME=$(mktemp -d) && gpg --batch --import /work/rpm-key.secret.asc
build_one() { # <tag> <repo dir>
  rpmbuild -bb --define "_topdir /tmp/rpm" --define "_sourcedir /work/rpm-build/SOURCES" \\
    "/work/rpm-build/SPECS/adea-$1.spec"
  mkdir -p "$2" && cp /tmp/rpm/RPMS/x86_64/*.rpm "$2"/ && rm -rf /tmp/rpm/RPMS
  rpmsign --define "_gpg_name ${key.fpr}" --addsign "$2"/*.rpm
  createrepo_c -q "$2"
  gpg --batch --yes --local-user '${key.fpr}' --armor --detach-sign "$2/repodata/repomd.xml"
}
step build-from; build_one ${releases[0]!.tag} /srv/from
step build-to; build_one ${releases[1]!.tag} /srv/to
cp /work/adea.repo /etc/yum.repos.d/adea.repo
# dnf5 only warns about a repository without repomd.xml.asc, so the package signature is the
# check that must hold: a correctly signed repository serving an unsigned package is refused.
step refuse-unsigned
mkdir -p /srv/unsigned && cp /srv/from/*.rpm /srv/unsigned/ && rpmsign --delsign /srv/unsigned/*.rpm
createrepo_c -q /srv/unsigned
gpg --batch --yes --local-user '${key.fpr}' --armor --detach-sign /srv/unsigned/repodata/repomd.xml
ln -s /srv/unsigned /repo
if out=$(dnf -y install adea 2>&1); then echo "$out"; echo 'an unsigned package was installed' >&2; exit 1; fi
echo "$out" | tail -5; echo "$out" | grep -q 'The package is not signed'
rm /repo && dnf clean all >/dev/null
ln -s /srv/from /repo
step install; dnf -y install adea
test "$(rpm -q --qf '%{VERSION}' adea)" = '${from}'
step launch-from; ${assertRun('launch-from', `${from} rpm`, fixture)}
rm /repo && ln -s /srv/to /repo
step upgrade; dnf -y --refresh upgrade adea
test "$(rpm -q --qf '%{VERSION}' adea)" = '${to}'
step launch-to; ${assertRun('launch-to', `${to} rpm`, fixture)}
step remove; dnf -y remove adea
! rpm -q adea
! command -v adea
step done
`,
      ca
    )
    collectSteps(run.out, steps, run.ok)
    results.push({ channel: 'rpm', image, ok: run.ok, steps })
    await writeFile(join(work, `rpm-${image.replace(/[^A-Za-z0-9.-]+/g, '_')}.log`), run.out)
  }
  return results
}

async function releaseToolsVersion(): Promise<string | undefined> {
  const manifest = JSON.parse(await readFile(join(root, 'apps/desktop/package.json'), 'utf8'))
  const name = '@adea-ai/app-framework-release-tools'
  return manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]
}

/** Turns the script's `::step` markers into steps; the last one fails when the run failed. */
export function collectSteps(output: string, steps: Step[], ok: boolean) {
  for (const match of output.matchAll(/^::step (\S+)$/gm)) steps.push({ name: match[1]!, ok: true })
  if (!ok) {
    const last = steps.at(-1)
    const detail = output.trim().split('\n').slice(-15).join('\n')
    if (last && last.name !== 'done') Object.assign(last, { ok: false, detail })
    else steps.push({ name: 'start', ok: false, detail })
  }
  return steps
}

export async function prove(
  options: Readonly<{
    channels: ProofChannel[]
    out: string
    feed?: string
    tags?: string[]
    ca?: string
    /** The release-tools CLI; tests point it at a stand-in. */
    releaseCli?: string
  }>
) {
  const { channels, out, feed, tags, ca, releaseCli = defaultReleaseCli } = options
  if (!isAbsolute(out)) throw new Error('Expected an absolute output directory')
  if (feed && (tags?.length !== 2 || !tags.every((tag) => TAG.test(tag))))
    throw new Error('--feed needs --from <tag> and --to <tag>')
  if (!existsSync(releaseCli))
    throw new Error(`release-tools planner not installed at ${releaseCli}`)
  if (!sh('docker', ['info']).ok) throw new Error('a running Docker daemon is required')
  await mkdir(out) // refuses an existing directory
  const work = join(out, 'work')
  await mkdir(work)
  // GnuPG's agent socket must fit a short path, so the throwaway key lives under the system tmpdir.
  const home = await mkdtemp(join(tmpdir(), 'adea-proof-gpg-'))
  const results: ProofResult[] = []
  let releases: Release[]
  try {
    const key = { home, fpr: proofKey(home) }
    releases = feed ? await feedReleases(work, feed, tags!) : await fixtureReleases(work)
    if (channels.includes('apt'))
      results.push(...(await proveApt(work, releases, key, !feed, ca, releaseCli)))
    if (channels.includes('rpm'))
      results.push(...(await proveRpm(work, releases, key, !feed, ca, releaseCli)))
  } finally {
    sh('gpgconf', ['--homedir', home, '--kill', 'all'])
    await rm(home, { recursive: true, force: true })
  }
  const proof = {
    schema: 'adea-package-channel-proof/v1',
    mode: feed ? 'release' : 'fixture',
    ...(feed ? { feed } : {}),
    from: releases[0]!.tag,
    to: releases[1]!.tag,
    releaseTools: await releaseToolsVersion(),
    // A throwaway key signed these repositories; a release signs with the pinned packaging key.
    signingKey: 'throwaway',
    ok: results.every((result) => result.ok),
    results,
  }
  await writeFile(join(out, 'proof.json'), `${JSON.stringify(proof, null, 2)}\n`)
  // Keep the logs and drop the key material and build trees.
  for (const entry of await readdir(work))
    if (!entry.endsWith('.log')) await rm(join(work, entry), { recursive: true, force: true })
  return proof
}

export async function main(
  argv: readonly string[],
  testing: Readonly<{ releaseCli?: string }> = {}
): Promise<number> {
  const [which, out, ...rest] = argv
  const option = (name: string) => {
    const at = rest.indexOf(name)
    return at === -1 ? undefined : rest[at + 1]
  }
  const channels: ProofChannel[] | undefined =
    which === 'all' ? ['apt', 'rpm'] : which === 'apt' || which === 'rpm' ? [which] : undefined
  if (!channels || !out) {
    console.error(
      'Usage: package-channel-proof.ts <apt|rpm|all> <new-output-dir> [--feed <url|dir> --from <tag> --to <tag>] [--ca <pem>]'
    )
    return 2
  }
  try {
    const feed = option('--feed')
    const from = option('--from')
    const to = option('--to')
    const proof = await prove({
      channels,
      out: resolve(out),
      feed,
      tags: feed ? [from ?? '', to ?? ''] : undefined,
      ca: option('--ca') && resolve(option('--ca')!),
      ...testing,
    })
    for (const result of proof.results) {
      const failed = result.steps.find((step) => !step.ok)
      console.log(
        `${result.channel} ${result.image}: ${result.ok ? 'PASS' : `FAIL at ${failed?.name}`}`
      )
      if (failed?.detail) console.log(failed.detail)
    }
    return proof.ok ? 0 : 1
  } catch (error) {
    console.error(String((error as Error).message ?? error))
    return 1
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
