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
import { spawn, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { Effect } from 'effect'
import { hostCommandEffect } from '../tooling/host-command.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'
import { scopedHostResponse } from '../tooling/host-http.ts'
import { root } from './package-channels.ts'

const policyDir = join(root, 'apps/desktop/release-policy')
const defaultReleaseCli = join(root, 'apps/desktop/node_modules/.bin/adea-release')
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export const PROOF_IMAGES = {
  // Debian 13: the release .deb needs glibc 2.38, which Debian 12 does not have.
  apt: [
    'public.ecr.aws/docker/library/debian:trixie',
    'public.ecr.aws/docker/library/ubuntu:24.04',
  ],
  // Fedora's own registry: quay.io drops a digest once the nightly rebuild replaces the tag.
  rpm: [
    'registry.fedoraproject.org/fedora:44@sha256:ce6443be3796094b617f566ca7e94c1e11b29e9ebc9942c60b269d31d87fef5b',
  ],
} as const
export type ProofChannel = keyof typeof PROOF_IMAGES

type Asset = { name: string; size: number; sha256: string }
type Manifest = { tag: string; channel: string; publishedAt?: string; assets: Asset[] }
type Release = {
  tag: string
  channel: string
  manifest: string
  files: Record<string, string>
  inputs: Asset[]
}
type Step = { name: string; ok: boolean; detail?: string }
export type ProofResult = { channel: ProofChannel; image: string; ok: boolean; steps: Step[] }

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const version = (tag: string) => tag.slice(1)

// Both tags have passed TAG. Compare decimal components without losing precision.
function isUpgrade(from: string, to: string): boolean {
  const target = version(to).split('.')
  for (const [index, part] of version(from).split('.').entries()) {
    if (part !== target[index]) return BigInt(part) < BigInt(target[index]!)
  }
  return false
}

const spawnWithInput = (input: string): typeof spawn =>
  ((command: string, commandArgs: readonly string[], spawnOptions: SpawnOptions) => {
    const child = spawn(command, commandArgs, {
      ...spawnOptions,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
    return child
  }) as typeof spawn

function shEffect(
  program: string,
  args: readonly string[],
  options: { cwd?: string; input?: string } = {}
): Effect.Effect<{ ok: boolean; out: string }> {
  return hostCommandEffect(program, args, {
    cwd: options.cwd,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
    capture: true,
    maxBuffer: 64 * 1024 * 1024,
    timeoutMs: 1_800_000,
    ...(options.input !== undefined ? { spawnProcess: spawnWithInput(options.input) } : {}),
  }).pipe(
    Effect.map((result) => ({
      ok: result.status === 0,
      out: `${result.stdout}${result.stderr}`,
    })),
    Effect.catch((failure) => {
      const error = failure instanceof HostOperationFailure ? failure.original : failure
      return Effect.succeed({ ok: false, out: String(error) })
    })
  )
}

function mustEffect(
  program: string,
  args: readonly string[],
  options: { cwd?: string; input?: string } = {}
): Effect.Effect<string, Error> {
  return shEffect(program, args, options).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.out)
        : Effect.fail(new Error(`${program} ${args[0]} failed: ${result.out.trim().slice(-800)}`))
    )
  )
}

// Use one fixed UTC timestamp for both synthetic archive formats (2000-01-01).
const FIXTURE_EPOCH = '946684800'

/** The tiny portable payload (Adea/bin/launcher) the fixture releases repackage. */
function fixturePayloadEffect(
  work: string,
  tag: string
): Effect.Effect<{ files: Record<string, string>; inputs: Asset[] }, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const tree = join(work, `payload-${tag}`)
    yield* hostNative(() => mkdir(join(tree, 'Adea/bin'), { recursive: true }))
    yield* hostNative(() => mkdir(join(tree, 'Adea/Resources/app'), { recursive: true }))
    yield* hostNative(() =>
      writeFile(
        join(tree, 'Adea/bin/launcher'),
        `#!/bin/sh\necho "adea fixture ${version(tag)} \${ADEA_LINUX_PACKAGE_FORMAT:-portable}"\n`
      )
    )
    yield* hostNative(() => chmod(join(tree, 'Adea/bin/launcher'), 0o755))
    yield* hostNative(() =>
      writeFile(
        join(tree, 'Adea/Resources/version.json'),
        JSON.stringify({ version: version(tag) }) + '\n'
      )
    )
    // Installed fixture files must be readable by desktop users even under umask 077.
    yield* mustEffect('chmod', ['-R', 'u=rwX,go=rX', join(tree, 'Adea')])
    const archiveName = `Adea-${tag}-linux-x64.tar.zst`
    const tarball = join(work, archiveName)
    // Bun compresses, so the host needs no zstd binary.
    yield* mustEffect('tar', [
      '--sort=name',
      `--mtime=@${FIXTURE_EPOCH}`,
      '--numeric-owner',
      '--owner=0',
      '--group=0',
      '-cf',
      `${tarball}.tar`,
      '-C',
      tree,
      'Adea',
    ])
    const tarBytes = yield* hostNative(() => readFile(`${tarball}.tar`))
    const compressed = yield* hostSync(() => Bun.zstdCompressSync(tarBytes))
    yield* hostNative(() => writeFile(tarball, compressed))
    yield* hostNative(() => rm(`${tarball}.tar`))
    // The fixture .deb starts the same payload from /usr/bin/adea-desktop, as the release one does.
    const deb = join(work, `deb-${tag}`)
    yield* hostNative(() => mkdir(join(deb, 'DEBIAN'), { recursive: true }))
    yield* hostNative(() => mkdir(join(deb, 'usr/lib'), { recursive: true }))
    yield* hostNative(() => mkdir(join(deb, 'usr/bin'), { recursive: true }))
    const bundle = join(deb, 'usr/lib/adea-desktop')
    yield* hostNative(() => cp(join(tree, 'Adea'), bundle, { recursive: true }))
    // Only the manager-owned copy carries the format marker.
    yield* hostNative(() => writeFile(join(bundle, 'Resources/app/.adea-linux-package'), 'deb\n'))
    yield* hostNative(() =>
      writeFile(
        join(deb, 'usr/bin/adea-desktop'),
        '#!/bin/sh\nexport ADEA_LINUX_PACKAGE_FORMAT=deb\nexec /usr/lib/adea-desktop/bin/launcher "$@"\n'
      )
    )
    yield* hostNative(() => chmod(join(deb, 'usr/bin/adea-desktop'), 0o755))
    yield* hostNative(() =>
      writeFile(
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
    )
    yield* mustEffect('chmod', ['-R', 'u=rwX,go=rX', deb])
    const debName = `Adea-${tag}-linux-x64.deb`
    const debFile = join(work, debName)
    yield* mustEffect('env', [
      `SOURCE_DATE_EPOCH=${FIXTURE_EPOCH}`,
      'dpkg-deb',
      '--root-owner-group',
      '--build',
      deb,
      debFile,
    ])
    const debBytes = yield* hostNative(() => readFile(debFile))
    return {
      files: { [archiveName]: tarball, [debName]: debFile },
      inputs: [
        { name: archiveName, size: compressed.length, sha256: sha256(compressed) },
        { name: debName, size: debBytes.length, sha256: sha256(debBytes) },
      ],
    }
  })
}

type ArtifactPolicy = {
  downloads: { artifact: string }[]
  channels: Record<string, { artifact?: string }>
}

/** Every release asset the channel policy reads, so a new channel can't leave the fixture short. */
export function artifactNames(policy: ArtifactPolicy, tag: string): string[] {
  const templates = [...policy.downloads, ...Object.values(policy.channels)].flatMap(
    (row) => row.artifact ?? []
  )
  return [...new Set(templates)].map((template) => template.replaceAll('{tag}', tag))
}

/** Two synthetic releases with every direct download the planner requires. */
function fixtureReleasesEffect(
  work: string
): Effect.Effect<Release[], HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const policyText = yield* hostNative(() =>
      readFile(join(policyDir, 'package-channels.json'), 'utf8')
    )
    const policy = yield* hostSync(() => JSON.parse(policyText) as ArtifactPolicy)
    const releases: Release[] = []
    for (const tag of ['v9.0.0', 'v9.0.1']) {
      const { files, inputs } = yield* fixturePayloadEffect(work, tag)
      const assets = [...inputs]
      // Every other artifact the policy names: listed so the plan is complete, never fetched.
      for (const name of artifactNames(policy, tag)) {
        if (name in files) continue
        assets.push({ name, size: 42, sha256: sha256(Buffer.from(`fixture:${name}`)) })
      }
      const manifest = join(work, `release-${tag}.json`)
      yield* hostNative(() =>
        writeFile(manifest, JSON.stringify({ tag, channel: 'daily', assets }))
      )
      releases.push({ tag, channel: 'daily', manifest, files, inputs })
    }
    return releases
  })
}

// Verify exactly the bytes staged for the native proof, without buffering a whole installer.
// The work directory belongs to this run. Only a complete verified copy gets its final name.
function stageLocalAssetEffect(source: string, target: string, asset: Asset) {
  const mismatch = () => new Error(`${asset.name} differs from the release manifest`)
  return hostNative(async (signal) => {
    const input = await open(source, 'r')
    const partial = target + '.partial'
    let cleanup = false
    try {
      const stat = await input.stat()
      if (!stat.isFile() || stat.size !== asset.size) throw mismatch()
      const output = await open(partial, 'wx', 0o600)
      cleanup = true
      try {
        const hash = createHash('sha256')
        const buffer = Buffer.alloc(256 * 1024)
        let size = 0
        while (true) {
          signal.throwIfAborted()
          const { bytesRead } = await input.read(buffer, 0, buffer.length, null)
          if (!bytesRead) break
          size += bytesRead
          if (size > asset.size) throw mismatch()
          const chunk = buffer.subarray(0, bytesRead)
          hash.update(chunk)
          await output.writeFile(chunk)
        }
        if (size !== asset.size || hash.digest('hex') !== asset.sha256) throw mismatch()
      } finally {
        await output.close()
      }
      await rename(partial, target)
      cleanup = false
    } finally {
      await input.close()
      if (cleanup) await rm(partial, { force: true })
    }
  })
}

/** Both tags' exact Linux assets from a feed, checked against each release manifest. */
function feedReleasesEffect(
  work: string,
  feed: string,
  tags: string[]
): Effect.Effect<Release[], HostOperationFailure | Error> {
  const read = (key: string): Effect.Effect<Buffer, HostOperationFailure | Error> => {
    if (!feed.startsWith('https://')) return hostNative(() => readFile(join(feed, key)))
    return Effect.scoped(
      Effect.gen(function* () {
        const { response } = yield* scopedHostResponse((signal) => {
          const base = new URL(feed)
          if (!base.pathname.endsWith('/')) base.pathname += '/'
          return fetch(new URL(key, base), { signal })
        })
        if (!response.ok)
          return yield* Effect.fail(new Error(`feed ${key}: HTTP ${response.status}`))
        return Buffer.from(yield* hostNative(() => response.arrayBuffer()))
      })
    )
  }
  return Effect.gen(function* () {
    const releases: Release[] = []
    for (const tag of tags) {
      const raw = yield* read(`${tag}/release.json`)
      const manifest = yield* hostSync(() => JSON.parse(raw.toString('utf8')) as Manifest)
      if (manifest.tag !== tag)
        return yield* Effect.fail(new Error(`release.json does not describe ${tag}`))
      const path = join(work, `release-${tag}.json`)
      yield* hostNative(() => writeFile(path, raw))
      const files: Record<string, string> = {}
      for (const name of [`Adea-${tag}-linux-x64.tar.zst`, `Adea-${tag}-linux-x64.deb`]) {
        const [asset, duplicate] = manifest.assets.filter((row) => row.name === name)
        if (duplicate)
          return yield* Effect.fail(new Error(`${name} is duplicated in the ${tag} release`))
        if (!asset) return yield* Effect.fail(new Error(`${name} is not in the ${tag} release`))
        const target = join(work, name)
        if (feed.startsWith('https://')) {
          const bytes = yield* read(`${tag}/${name}`)
          if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256)
            return yield* Effect.fail(new Error(`${name} differs from the release manifest`))
          yield* hostNative(() => writeFile(target, bytes))
        } else {
          yield* stageLocalAssetEffect(join(feed, tag, name), target, asset)
        }
        files[name] = target
      }
      releases.push({
        tag,
        channel: manifest.channel,
        manifest: path,
        files,
        inputs: manifest.assets
          .filter(({ name }) => Object.hasOwn(files, name))
          .map(({ name, size, sha256: digest }) => ({ name, size, sha256: digest })),
      })
    }
    return releases
  })
}

type PlanEntry = { out: string; track: string }

function planOnceEffect(
  work: string,
  release: Release,
  releaseCli: string,
  aptSuite: string
): Effect.Effect<PlanEntry, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const policyText = yield* hostNative(() =>
      readFile(join(policyDir, 'package-channels.json'), 'utf8')
    )
    const policy = yield* hostSync(() => JSON.parse(policyText))
    policy.channels.apt = { ...policy.channels.apt, suite: aptSuite }
    // Only the two repository channels are proved, so a release without another platform's files
    // still plans.
    delete policy.downloads
    const policyPath = join(work, `policy-${release.tag}.json`)
    yield* hostNative(() => writeFile(policyPath, JSON.stringify(policy)))
    // A cross-channel proof (for example Stable -> next Daily candidate) stages both versions into
    // one APT suite so the single rendered .sources file resolves both repo-from and repo-to.
    let manifestPath = release.manifest
    if (release.channel !== aptSuite) {
      const raw = yield* hostNative(() => readFile(release.manifest, 'utf8'))
      const parsed = yield* hostSync(() => JSON.parse(raw) as Record<string, unknown>)
      manifestPath = join(work, `manifest-plan-${release.tag}.json`)
      yield* hostNative(() =>
        writeFile(manifestPath, JSON.stringify({ ...parsed, channel: aptSuite }))
      )
    }
    const out = join(work, `plan-${release.tag}`)
    yield* mustEffect(releaseCli, ['package-channels', policyPath, manifestPath, out, 'apt', 'rpm'])
    return { out, track: aptSuite }
  })
}

/** A key made for this run only, in its own GnuPG home. Returns its fingerprint. */
function proofKeyEffect(home: string): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    yield* mustEffect('gpg', [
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
    const listing = yield* mustEffect('gpg', [
      '--batch',
      '--homedir',
      home,
      '--with-colons',
      '--list-keys',
    ])
    const fingerprint = /^fpr:+([A-F0-9]{40}):/m.exec(listing)?.[1]
    if (!fingerprint)
      return yield* Effect.fail(new Error('could not read the proof key fingerprint'))
    return fingerprint
  })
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
type ContainerRuntime = 'docker' | 'podman'

function resolveContainerRuntimeEffect(): Effect.Effect<ContainerRuntime, Error> {
  return Effect.gen(function* () {
    if ((yield* shEffect('docker', ['info'])).ok) return 'docker'
    if ((yield* shEffect('podman', ['info'])).ok) return 'podman'
    return yield* Effect.fail(new Error('a running Docker or Podman daemon is required'))
  })
}

function inContainerEffect(
  runtime: ContainerRuntime,
  image: string,
  mounts: Record<string, string>,
  script: string,
  ca: string | undefined
): Effect.Effect<{ ok: boolean; out: string }> {
  const args = ['run', '--rm', '-i', '--network', 'host']
  for (const [host, target] of Object.entries(mounts)) args.push('-v', `${host}:${target}:ro`)
  args.push('--platform', 'linux/amd64')
  if (ca) args.push('-v', `${ca}:/proof-ca.crt:ro`)
  return shEffect(runtime, [...args, image, 'bash', '-euo', 'pipefail', '-s'], {
    input: `${trustCa}${script}`,
  })
}

// A fixture launcher prints its version and package format. A real release is a desktop app that
// needs a display. Verify its launcher and the on-disk ownership marker without claiming a GUI launch.
const assertRun = (step: string, command: string, expected: string, fixture: boolean) =>
  fixture
    ? `out=$(${command}) && echo "$out" && case "$out" in *'${expected}'*) ;; *) echo "${step}: unexpected output" >&2; exit 1;; esac`
    : `test -x "$(command -v ${command})"
bundle=${command === 'adea-desktop' ? '/usr/lib/adea-desktop' : '/usr/lib64/adea'}
test -x "$bundle/bin/launcher"
marker=$(cat "$bundle/Resources/app/.adea-linux-package")
test "$marker" = '${command === 'adea-desktop' ? 'deb' : 'rpm'}'
echo "manager marker: $marker"
cat "$bundle/Resources/version.json"
echo`

function proveAptEffect(
  runtime: ContainerRuntime,
  work: string,
  releases: Release[],
  key: { home: string; fpr: string },
  fixture: boolean,
  ca: string | undefined,
  releaseCli: string,
  planFor: (release: Release) => Effect.Effect<PlanEntry, HostOperationFailure | Error>
): Effect.Effect<ProofResult[], HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const results: ProofResult[] = []
    const repos: string[] = []
    let sources = ''
    for (const release of releases) {
      const { out, track } = yield* planFor(release)
      sources = yield* hostNative(() => readFile(join(out, 'apt/adea-desktop.sources'), 'utf8'))
      const aptPolicyText = yield* hostNative(() =>
        readFile(join(policyDir, 'apt-repository.json'), 'utf8')
      )
      const aptPolicy = yield* hostSync(() => JSON.parse(aptPolicyText))
      const debName = `Adea-${release.tag}-linux-x64.deb`
      const policyPath = join(work, `apt-policy-${release.tag}.json`)
      yield* hostNative(() =>
        writeFile(policyPath, JSON.stringify({ ...aptPolicy, assetName: debName, suite: track }))
      )
      const repo = join(work, `apt-repo-${release.tag}`)
      yield* mustEffect(releaseCli, [
        'stage-apt-repository',
        release.tag,
        policyPath,
        release.manifest,
        release.files[debName]!,
        repo,
        key.home,
        key.fpr,
      ])
      // APT reads the mounted indexes as _apt. Only the public repository needs these modes.
      yield* mustEffect('chmod', ['-R', 'u=rwX,go=rX', repo])
      repos.push(repo)
    }
    const keyring = join(work, 'apt-keyring.gpg')
    yield* mustEffect('gpg', [
      '--batch',
      '--homedir',
      key.home,
      '--output',
      keyring,
      '--export',
      key.fpr,
    ])
    // The rendered .sources file as users get it, with only the repository URI pointed at the mount.
    const uri = /^URIs:\s*(\S+)/m.exec(sources)?.[1]
    const signedBy = /^Signed-By:\s*(\S+)/m.exec(sources)?.[1]
    if (!uri || !signedBy)
      return yield* Effect.fail(new Error('the planned APT sources file has no URIs or Signed-By'))
    const local = sources.replace(uri, 'file:/repo/')
    yield* hostNative(() => writeFile(join(work, 'adea-desktop.sources'), local))
    const [from, to] = releases.map((release) => version(release.tag))
    for (const image of PROOF_IMAGES.apt) {
      const steps: Step[] = []
      const run = yield* inContainerEffect(
        runtime,
        image,
        { [repos[0]!]: '/repo-from', [repos[1]!]: '/repo-to', [work]: '/work' },
        `
export DEBIAN_FRONTEND=noninteractive
step() { echo "::step $1"; }
mkdir -p "$(dirname '${signedBy}')"
install -m 0644 /work/apt-keyring.gpg '${signedBy}'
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
step launch-from; ${assertRun('launch-from', 'adea-desktop', from!, fixture)}
rm /repo && ln -s /repo-to /repo
step upgrade; apt-get update -o APT::Update::Error-Mode=any && apt-get upgrade -y
test "$(dpkg-query -W -f='\${Version}' adea-desktop)" = '${to}'
step launch-to; ${assertRun('launch-to', 'adea-desktop', to!, fixture)}
step remove; apt-get remove -y adea-desktop
if dpkg-query -W -f='\${Status}' adea-desktop 2>/dev/null | grep -q 'install ok installed'; then exit 1; fi
if command -v adea-desktop; then exit 1; fi
test ! -e /usr/lib/adea-desktop/Resources/app/.adea-linux-package
step done
`,
        ca
      )
      collectSteps(run.out, steps, run.ok)
      results.push({ channel: 'apt', image, ok: run.ok, steps })
      yield* hostNative(() =>
        writeFile(join(work, `apt-${image.replace(/[^A-Za-z0-9.-]+/g, '_')}.log`), run.out)
      )
    }
    return results
  })
}

function proveRpmEffect(
  runtime: ContainerRuntime,
  work: string,
  releases: Release[],
  key: { home: string; fpr: string },
  fixture: boolean,
  ca: string | undefined,
  planFor: (release: Release) => Effect.Effect<PlanEntry, HostOperationFailure | Error>
): Effect.Effect<ProofResult[], HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const build = join(work, 'rpm-build')
    yield* hostNative(() => mkdir(join(build, 'SOURCES'), { recursive: true }))
    yield* hostNative(() => mkdir(join(build, 'SPECS'), { recursive: true }))
    let repoFile = ''
    for (const release of releases) {
      const { out } = yield* planFor(release)
      const tarball = `Adea-${release.tag}-linux-x64.tar.zst`
      yield* hostNative(() => cp(release.files[tarball]!, join(build, 'SOURCES', tarball)))
      yield* hostNative(() =>
        cp(join(out, 'rpm/adea.spec'), join(build, 'SPECS', `adea-${release.tag}.spec`))
      )
      repoFile = yield* hostNative(() => readFile(join(out, 'rpm/adea.repo'), 'utf8'))
    }
    const armored = join(work, 'rpm-key.asc')
    yield* mustEffect('gpg', [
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
    yield* mustEffect('gpg', [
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
      return yield* Effect.fail(
        new Error('the planned .repo file must check package and repository signatures')
      )
    // The rendered .repo file as users get it, with only its URLs pointed at the mounted repository.
    yield* hostNative(() =>
      writeFile(
        join(work, 'adea.repo'),
        repoFile.replace(baseurl, 'file:///repo/').replace(gpgkey, 'file:///work/rpm-key.asc')
      )
    )
    const [from, to] = releases.map((release) => version(release.tag))
    const results: ProofResult[] = []
    for (const image of PROOF_IMAGES.rpm) {
      const steps: Step[] = []
      const run = yield* inContainerEffect(
        runtime,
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
# Check metadata independently of the signed package, using only the rendered fixture repository.
dnf --version
rpm --import /work/rpm-key.asc
rpm -Kv /srv/from/*.rpm
expected=$(rpm -qp --qf '%{NAME}-%{EPOCHNUM}:%{VERSION}-%{RELEASE}.%{ARCH}' /srv/from/*.rpm)
repo_id=$(sed -n 's/^\\[\\(.*\\)\\]$/\\1/p' /work/adea.repo)
test -n "$repo_id"
metadata_case() {
  local mode=$1 dir="/tmp/metadata-$1" rc=0
  mkdir -p "$dir/root" "$dir/repos"
  cp /work/adea.repo "$dir/repos/adea.repo"
  ln -s "/srv/$mode" /repo
  dnf -y --installroot="$dir/root" --use-host-config --releasever=44 \\
    --setopt="reposdir=$dir/repos" --setopt="$repo_id.skip_if_unavailable=0" --refresh \\
    repoquery --queryformat '%{name}-%{epoch}:%{version}-%{release}.%{arch}' adea \\
    >"$dir/out" 2>"$dir/err" || rc=$?
  cat "$dir/out" "$dir/err"
  rm /repo
  if [ "$mode" = from ]; then
    test "$rc" = 0 && test "$(cat "$dir/out")" = "$expected"
  else
    test "$rc" != 0
    test -z "$(cat "$dir/out")"
    if [ "$mode" = missing ]; then
      grep -q 'GPG signature is not available' "$dir/err"
    else
      grep -q 'Bad PGP signature' "$dir/err"
    fi
  fi
}
cp -a /srv/from /srv/missing
rm /srv/missing/repodata/repomd.xml.asc
cp -a /srv/from /srv/mismatch
# Only the detached metadata signature changes; the RPM and metadata bytes stay identical.
gpg --batch --yes --local-user '${key.fpr}' --armor --detach-sign \\
  --output /srv/mismatch/repodata/repomd.xml.asc /srv/to/repodata/repomd.xml
step metadata-valid; metadata_case from
step metadata-missing; metadata_case missing
step metadata-mismatch; metadata_case mismatch
# Separately verify refusal of an unsigned RPM served by correctly signed metadata.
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
step launch-from; ${assertRun('launch-from', 'adea', `${from} rpm`, fixture)}
rm /repo && ln -s /srv/to /repo
step upgrade; dnf -y --refresh upgrade adea
test "$(rpm -q --qf '%{VERSION}' adea)" = '${to}'
step launch-to; ${assertRun('launch-to', 'adea', `${to} rpm`, fixture)}
step remove; dnf -y remove adea
if rpm -q adea || command -v adea; then exit 1; fi
test ! -e /usr/lib64/adea/Resources/app/.adea-linux-package
step done
`,
        ca
      )
      collectSteps(run.out, steps, run.ok)
      results.push({ channel: 'rpm', image, ok: run.ok, steps })
      yield* hostNative(() =>
        writeFile(join(work, `rpm-${image.replace(/[^A-Za-z0-9.-]+/g, '_')}.log`), run.out)
      )
    }
    return results
  })
}

function releaseToolsVersionEffect(): Effect.Effect<string | undefined, HostOperationFailure> {
  return Effect.gen(function* () {
    const text = yield* hostNative(() => readFile(join(root, 'apps/desktop/package.json'), 'utf8'))
    const manifest = yield* hostSync(
      () =>
        JSON.parse(text) as {
          dependencies?: Record<string, string>
          devDependencies?: Record<string, string>
        }
    )
    const name = '@adea-ai/app-framework-release-tools'
    return manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]
  })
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

function proveEffect(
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
  return Effect.gen(function* () {
    const { channels, out, feed, tags, ca, releaseCli = defaultReleaseCli } = options
    if (!isAbsolute(out))
      return yield* Effect.fail(new Error('Expected an absolute output directory'))
    if (feed && (tags?.length !== 2 || !tags.every((tag) => TAG.test(tag))))
      return yield* Effect.fail(new Error('--feed needs --from <tag> and --to <tag>'))
    if (feed && tags && !isUpgrade(tags[0]!, tags[1]!))
      return yield* Effect.fail(new Error('--from must be older than --to'))
    if (!(yield* hostSync(() => existsSync(releaseCli))))
      return yield* Effect.fail(new Error(`release-tools planner not installed at ${releaseCli}`))
    const runtime = yield* resolveContainerRuntimeEffect()
    yield* hostNative(() => mkdir(out)) // refuses an existing directory
    const work = join(out, 'work')
    const plans = new Map<string, PlanEntry>()
    let aptSuite = 'daily'
    const planFor = (release: Release): Effect.Effect<PlanEntry, HostOperationFailure | Error> => {
      const cached = plans.get(release.tag)
      if (cached) return Effect.succeed(cached)
      return planOnceEffect(work, release, releaseCli, aptSuite).pipe(
        Effect.tap((entry) => Effect.sync(() => void plans.set(release.tag, entry)))
      )
    }
    const { results, releases } = yield* Effect.scoped(
      Effect.gen(function* () {
        // Only clean up a work directory created by this run. Keep logs even on failure.
        yield* Effect.acquireRelease(
          hostNative(() => mkdir(work)),
          () =>
            hostNative(async () => {
              for (const entry of await readdir(work, { withFileTypes: true })) {
                if (entry.isFile() && entry.name.endsWith('.log')) continue
                await rm(join(work, entry.name), { recursive: true, force: true })
              }
            }).pipe(Effect.orDie)
        )
        // GnuPG's agent socket must fit a short path, so the throwaway key lives under the system tmpdir.
        const home = yield* Effect.acquireRelease(
          hostNative(() => mkdtemp(join(tmpdir(), 'adea-proof-gpg-'))),
          (dir) =>
            shEffect('gpgconf', ['--homedir', dir, '--kill', 'all']).pipe(
              Effect.andThen(
                hostNative(() => rm(dir, { recursive: true, force: true })).pipe(Effect.ignore)
              )
            )
        )
        const proofResults: ProofResult[] = []
        const key = { home, fpr: yield* proofKeyEffect(home) }
        const loaded = feed
          ? yield* feedReleasesEffect(work, feed, tags!)
          : yield* fixtureReleasesEffect(work)
        aptSuite = loaded[0]?.channel === 'stable' ? 'stable' : 'daily'
        if (channels.includes('apt'))
          proofResults.push(
            ...(yield* proveAptEffect(runtime, work, loaded, key, !feed, ca, releaseCli, planFor))
          )
        if (channels.includes('rpm'))
          proofResults.push(
            ...(yield* proveRpmEffect(runtime, work, loaded, key, !feed, ca, planFor))
          )
        return { results: proofResults, releases: loaded }
      })
    )
    const proof = {
      schema: 'adea-package-channel-proof/v1',
      mode: feed ? 'release' : 'fixture',
      ...(feed ? { feed } : {}),
      from: releases[0]!.tag,
      to: releases[1]!.tag,
      inputs: releases.map(({ tag, inputs }) => ({ tag, assets: inputs })),
      releaseTools: yield* releaseToolsVersionEffect(),
      // A throwaway key signed these repositories; a release signs with the pinned packaging key.
      signingKey: 'throwaway',
      ok: results.every((result) => result.ok),
      results,
    }
    yield* hostNative(() =>
      writeFile(join(out, 'proof.json'), `${JSON.stringify(proof, null, 2)}\n`)
    )
    return proof
  })
}

export function prove(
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
  return runHostEffect(proveEffect(options))
}

function mainEffect(
  argv: readonly string[],
  testing: Readonly<{ releaseCli?: string }> = {}
): Effect.Effect<number> {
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
    return Effect.succeed(2)
  }
  const feed = option('--feed')
  const from = option('--from')
  const to = option('--to')
  const caOption = option('--ca')
  return proveEffect({
    channels,
    out: resolve(out),
    feed,
    tags: feed ? [from ?? '', to ?? ''] : undefined,
    ca: caOption && resolve(caOption),
    ...testing,
  }).pipe(
    Effect.map((proof) => {
      for (const result of proof.results) {
        const failed = result.steps.find((step) => !step.ok)
        console.log(
          `${result.channel} ${result.image}: ${result.ok ? 'PASS' : `FAIL at ${failed?.name}`}`
        )
        if (failed?.detail) console.log(failed.detail)
      }
      return proof.ok ? 0 : 1
    }),
    Effect.catch((failure) =>
      Effect.sync(() => {
        const error = failure instanceof HostOperationFailure ? failure.original : failure
        console.error(String((error as Error).message ?? error))
        return 1
      })
    )
  )
}

export function main(
  argv: readonly string[],
  testing: Readonly<{ releaseCli?: string }> = {}
): Promise<number> {
  return runHostEffect(mainEffect(argv, testing))
}

if (import.meta.main) {
  let code = 1
  await runHostMain(
    mainEffect(process.argv.slice(2)).pipe(
      Effect.map((exit) => {
        code = exit
      })
    )
  )
  process.exit(process.exitCode ?? code)
}
