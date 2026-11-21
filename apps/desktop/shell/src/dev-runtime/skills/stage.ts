// Checks a skill staged for install before anything reaches a harness folder, and copies it into
// place. Staged content is untrusted: a link of any kind, a special file, an unsafe name, a path
// that is too deep or too long, or a folder over the size budget is refused. Nothing in a skill
// is ever run; files are copied byte for byte.
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { SkillFile } from './digest'
import { SkillError } from './errors'
import { parseSkillFrontmatter } from './scan'
import { isSafeRelativePath, skillFolderName } from './targets'

export type StageLimits = Readonly<{
  files: number
  bytes: number
  depth: number
}>

const STAGE_LIMITS: StageLimits = Object.freeze({
  files: 512,
  bytes: 8 * 1024 * 1024,
  depth: 8,
})

export type StagedSkill = Readonly<{
  name: string
  files: readonly SkillFile[]
  hasScripts: boolean
}>

/** Reads and checks a staged skill folder. `name` is the name the plan was asked to install. */
export async function readStagedSkill(
  root: string,
  name: string,
  limits: StageLimits = STAGE_LIMITS
): Promise<StagedSkill> {
  const files: SkillFile[] = []
  let bytes = 0
  const walk = async (dir: string, prefix: string, depth: number) => {
    const entries = (await readdir(dir)).toSorted()
    for (const entry of entries) {
      const path = prefix + entry
      if (!isSafeRelativePath(path))
        throw new SkillError('unsafe-path', `${name} has an unsafe file name: ${path}`)
      const full = join(dir, entry)
      const stats = await lstat(full)
      if (stats.isSymbolicLink())
        throw new SkillError('unsafe-path', `${name} contains a link: ${path}`)
      if (stats.isDirectory()) {
        if (depth >= limits.depth) throw new SkillError('unsafe-path', `${name} is nested too deep`)
        await walk(full, `${path}/`, depth + 1)
        continue
      }
      if (!stats.isFile())
        throw new SkillError('unsafe-path', `${name} contains a special file: ${path}`)
      if (files.length >= limits.files || bytes + stats.size > limits.bytes)
        throw new SkillError('unsafe-path', `${name} is larger than ADEA installs`)
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const read = await handle.readFile()
        bytes += read.byteLength
        files.push({ path, bytes: read, executable: (stats.mode & 0o111) !== 0 })
      } finally {
        await handle.close()
      }
    }
  }
  const top = await lstat(root)
  if (!top.isDirectory() || top.isSymbolicLink())
    throw new SkillError('unsafe-path', `${name} was not staged as a folder`)
  await walk(root, '', 0)
  const skillMd = files.find((file) => file.path === 'SKILL.md')
  if (!skillMd) throw new SkillError('unsafe-path', `${name} has no SKILL.md`)
  const front = parseSkillFrontmatter(Buffer.from(skillMd.bytes).toString('utf8', 0, 8192))
  if (!front.name || !front.description)
    throw new SkillError('unsafe-path', `${name} has no name or description in SKILL.md`)
  if (skillFolderName(front.name) !== skillFolderName(name))
    throw new SkillError('unsafe-path', `${name} declares another name: ${front.name}`)
  return {
    name,
    files,
    hasScripts: files.some(
      (file) =>
        file.executable ||
        file.path.split('/')[0] === 'scripts' ||
        /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|exe)$/i.test(file.path)
    ),
  }
}

/**
 * Writes checked files into a new folder. The folder must not exist; files are created
 * exclusively, so nothing in the way is followed or overwritten.
 */
export async function writeSkillFiles(target: string, files: readonly SkillFile[]): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  await mkdir(target)
  for (const file of files) {
    if (!isSafeRelativePath(file.path)) throw new SkillError('unsafe-path', file.path)
    const path = join(target, ...file.path.split('/'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, file.bytes, { flag: 'wx', mode: 0o644 })
    if (file.executable) await chmod(path, 0o755)
  }
}
