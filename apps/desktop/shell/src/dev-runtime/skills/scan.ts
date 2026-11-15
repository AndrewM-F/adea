// Finds the skills installed on this machine: folders holding a `SKILL.md` under each harness's
// own skills directory. Read-only and bounded: a fixed list of roots under the home directory, a
// fixed depth, a capped file read, and no skill content beyond its name and description.
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import {
  INSTALLED_SKILLS_MAX,
  type InstalledSkill,
} from '../../../../../../packages/types/src/dev-runtime'

type SkillRoot = Readonly<{
  source: string
  path: readonly string[]
  depth: number
  /** Folder names directly under the root that hold no installed skills. */
  skip?: readonly string[]
}>

/**
 * Where each harness keeps skills, relative to the home directory. `depth` is how many folder
 * levels under the root may hold a skill: 1 is `root/<skill>/SKILL.md`; plugin and category
 * layouts nest deeper.
 */
const SKILL_ROOTS: readonly SkillRoot[] = Object.freeze([
  // The shared folder comes first: other harnesses mostly link into it.
  { source: 'Agents', path: ['.agents', 'skills'], depth: 3 },
  { source: 'Agents', path: ['.config', 'agents', 'skills'], depth: 3 },
  { source: 'Claude Code', path: ['.claude', 'skills'], depth: 3 },
  // Installed plugins live under `cache` and `synced`; `marketplaces` holds whole catalogs.
  {
    source: 'Claude Code plugins',
    path: ['.claude', 'plugins'],
    depth: 7,
    skip: ['marketplaces', 'repos'],
  },
  { source: 'Codex', path: ['.codex', 'skills'], depth: 3 },
  { source: 'OpenCode', path: ['.config', 'opencode', 'skill'], depth: 3 },
  { source: 'OpenCode', path: ['.config', 'opencode', 'skills'], depth: 3 },
  { source: 'Cursor', path: ['.cursor', 'skills'], depth: 3 },
  { source: 'Gemini', path: ['.gemini', 'skills'], depth: 3 },
  { source: 'Pi', path: ['.pi', 'agent', 'skills'], depth: 3 },
  { source: 'Amp', path: ['.config', 'amp', 'skills'], depth: 3 },
  { source: 'Goose', path: ['.config', 'goose', 'skills'], depth: 3 },
  { source: 'Copilot', path: ['.copilot', 'skills'], depth: 3 },
  { source: 'Droid', path: ['.factory', 'skills'], depth: 3 },
  { source: 'Windsurf', path: ['.codeium', 'windsurf', 'skills'], depth: 3 },
  { source: 'Kilo', path: ['.kilocode', 'skills'], depth: 3 },
  { source: 'Hermes', path: ['.hermes', 'skills'], depth: 3 },
])

const SKILL_FILE = 'SKILL.md'
/** Frontmatter sits at the top of the file; nothing past this is read. */
const HEAD_BYTES = 8 * 1024
/** Folders listed per directory; a larger one is not a skills folder. */
const ENTRIES_MAX = 2000
const SKIPPED = new Set(['node_modules', '.git'])

function clean(value: string, max: number): string {
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/** The `name` and `description` of a SKILL.md's YAML frontmatter, when it has them. */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return {}
  const lines = match[1]!.split(/\r?\n/)
  const read = (key: string): string | undefined => {
    const index = lines.findIndex((line) => line.startsWith(`${key}:`))
    if (index < 0) return undefined
    let value = lines[index]!.slice(key.length + 1).trim()
    // A block scalar (`|`, `>`) or an empty value continues on the indented lines below.
    if (value === '' || /^[|>][+-]?$/.test(value)) {
      const block: string[] = []
      for (const line of lines.slice(index + 1)) {
        if (line.trim() !== '' && !/^\s/.test(line)) break
        block.push(line.trim())
      }
      value = block.join(' ')
    } else if (
      value.length > 1 &&
      (value[0] === '"' || value[0] === "'") &&
      value.at(-1) === value[0]
    )
      value = value.slice(1, -1)
    return clean(value, 512) || undefined
  }
  const name = read('name')
  const description = read('description')
  return {
    ...(name ? { name: name.slice(0, 128) } : {}),
    ...(description ? { description } : {}),
  }
}

async function readHead(path: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(path)
    return bytes.subarray(0, HEAD_BYTES).toString('utf8')
  } catch {
    return undefined
  }
}

async function collect(
  directory: string,
  source: string,
  depth: number,
  found: Map<string, InstalledSkill & { sources: string[] }>,
  skip: ReadonlySet<string> = new Set()
): Promise<void> {
  if (found.size >= INSTALLED_SKILLS_MAX) return
  let names: string[]
  try {
    names = (await readdir(directory)).slice(0, ENTRIES_MAX).toSorted()
  } catch {
    return
  }
  if (names.includes(SKILL_FILE)) {
    // One skill linked into several harnesses is one row that names each of them.
    const real = await realpath(directory).catch(() => directory)
    const known = found.get(real)
    if (known) {
      if (!known.sources.includes(source)) known.sources.push(source)
      return
    }
    const head = await readHead(join(directory, SKILL_FILE))
    if (head === undefined) return
    const { name, description } = parseSkillFrontmatter(head)
    found.set(real, {
      name: name ?? (clean(basename(directory), 128) || 'skill'),
      ...(description ? { description } : {}),
      source,
      sources: [source],
      path: real,
    })
    // A skill's own folder holds its files, not more skills.
    return
  }
  if (depth <= 0) return
  for (const name of names) {
    if (SKIPPED.has(name) || skip.has(name)) continue
    const child = join(directory, name)
    try {
      // `stat` follows links: skills are often linked in from a shared folder.
      if (!(await stat(child)).isDirectory()) continue
    } catch {
      continue
    }
    await collect(child, source, depth - 1, found)
  }
}

/** Every skill under the known roots, by name; a folder reached through links is listed once. */
export async function scanInstalledSkills(
  home: string = homedir(),
  roots: readonly SkillRoot[] = SKILL_ROOTS
): Promise<InstalledSkill[]> {
  const found = new Map<string, InstalledSkill & { sources: string[] }>()
  for (const root of roots)
    await collect(join(home, ...root.path), root.source, root.depth, found, new Set(root.skip))
  return [...found.values()]
    .map(({ sources, ...skill }) => ({ ...skill, source: sources.join(', ').slice(0, 256) }))
    .toSorted((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
    .slice(0, INSTALLED_SKILLS_MAX)
}
