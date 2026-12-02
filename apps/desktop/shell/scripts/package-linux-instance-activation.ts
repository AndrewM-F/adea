import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const LINUX_ACTIVATION_HELPER = 'linux-instance-activation.js'
export const LINUX_ACTIVATION_GUARD =
  'if (!(await __adeaLinuxInstanceLock(identifier, channel, name, '
export const LINUX_ACTIVATION_LOADER =
  'join(binDirectory, "..", "Resources", "linux-instance-activation.js")'

export function launcherUsesLinuxActivation(launcher: string): boolean {
  const guard = launcher.includes(LINUX_ACTIVATION_GUARD)
  if (guard !== launcher.includes(LINUX_ACTIVATION_LOADER))
    throw new Error('Linux launcher has an incomplete instance activation protocol')
  return guard
}

export async function linuxInstanceActivationBytes(): Promise<Buffer> {
  const source = join(import.meta.dir, '../src/linux-instance-activation.ts')
  const build = await Bun.build({ entrypoints: [source], target: 'bun', minify: true })
  if (!build.success || build.outputs.length !== 1)
    throw new Error('Could not bundle the Linux instance activation helper')
  return Buffer.from(await build.outputs[0]!.arrayBuffer())
}

export async function packageLinuxInstanceActivation(root: string): Promise<void> {
  let bytes: Buffer | undefined
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const resources = join(root, entry.name, 'Resources')
    const launcher = await readFile(join(resources, 'main.js'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!launcher || !launcherUsesLinuxActivation(launcher)) continue
    bytes ??= await linuxInstanceActivationBytes()
    const helper = join(resources, LINUX_ACTIVATION_HELPER)
    try {
      await writeFile(helper, bytes, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!(await lstat(helper)).isFile() || !bytes.equals(await readFile(helper)))
        throw new Error('Linux instance activation helper differs from its source build', {
          cause: error,
        })
    }
  }
}
