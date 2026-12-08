import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { buildLinuxFormats } from '@adea-ai/app-framework-release-tools'

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

/** Only called after the shared Framework and Adea gates inspect the exact staged archive. */
export async function stageGithubPreviewLinux(args: {
  archive: string
  output: string
  tool: string
  runtime: string
  tag: string
  sourceSha: string
}) {
  const { archive, output, tool, runtime, tag, sourceSha } = args
  const arch = process.arch
  if (process.platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error('Native Linux hosted packaging is required')
  const root = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).stdout.trim()
  const git = (gitArgs: string[]) => {
    const result = spawnSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error('Cannot verify the hosted Linux source')
    return result.stdout.trim()
  }
  if (git(['rev-parse', 'HEAD']) !== sourceSha || !isAbsolute(root))
    throw new Error('Linux preview policy checkout differs from the admitted protected source')
  const policyPath = 'packaging/linux-candidate/' + arch + '.json'
  const current = await readFile(resolve(root, policyPath), 'utf8')
  if (current.trim() !== git(['show', sourceSha + ':' + policyPath]))
    throw new Error('Linux preview packaging policy was changed after checkout')
  const { schema, renderer, appimagetoolSha256, runtimeSha256, policy } = JSON.parse(current)
  const archiveSize = (await lstat(archive)).size
  if (
    schema !== 'linux-format-build-policy/v1' ||
    renderer !== 'cef' ||
    policy?.bundleRoot !== 'Adea' ||
    policy?.desktopId !== 'dev.adea.desktop' ||
    !/^[a-f0-9]{64}$/.test(appimagetoolSha256) ||
    !/^[a-f0-9]{64}$/.test(runtimeSha256) ||
    basename(archive) !== 'Adea-' + tag + '-linux-' + arch + '.tar.zst' ||
    archiveSize < 1 ||
    archiveSize > 1024 ** 3
  )
    throw new Error('Invalid source-bound Linux preview format policy or archive')
  const archiveSha256 = await digest(archive)
  await buildLinuxFormats(
    {
      architecture: arch,
      privateCandidate: { appName: 'Adea', archiveName: basename(archive), archiveSize },
      tag,
      sourceSha,
      expectedSourceSha: sourceSha,
      sourceDateEpoch: Number(git(['show', '-s', '--format=%ct', sourceSha])),
      archive: { path: archive, sha256: archiveSha256 },
      tool: { path: tool, sha256: appimagetoolSha256 },
      runtime: { path: runtime, sha256: runtimeSha256 },
      policy,
      output,
    },
    {
      os: 'linux',
      arch,
      inspectAppArchive: async (copy: string) => {
        if ((await digest(copy)) !== archiveSha256)
          throw new Error('Linux packaging input differs from the inspected staged archive')
      },
      run: async (
        name: string,
        values: string[],
        options?: { executable?: string; env?: NodeJS.ProcessEnv }
      ) => {
        const command =
          name === 'dpkg-deb'
            ? '/usr/bin/dpkg-deb'
            : name === 'tar'
              ? '/usr/bin/tar'
              : name === 'appimagetool'
                ? options?.executable
                : undefined
        if (!command || !isAbsolute(command))
          throw new Error('Unexpected native Linux packaging tool')
        const result = spawnSync(command, values, {
          env: { PATH: '/usr/bin:/bin', ...options?.env },
          stdio: 'inherit',
          timeout: 600_000,
        })
        if (result.status !== 0) throw new Error('Native Linux preview packaging failed: ' + name)
      },
    }
  )
}
