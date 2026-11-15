// Skills installed on this machine (`dev.skills.installed`): the folders holding a `SKILL.md`
// under each harness's own skills directory. Read-only; the runtime never runs or edits a skill.
import { exactKeys, fail, record, stringValue } from './dev-runtime-validation-internal'

export type InstalledSkill = Readonly<{
  /** The skill's name: its frontmatter `name`, else its folder name. */
  name: string
  /** The frontmatter `description`, cut to one bounded line. */
  description?: string
  /** Who reads this skill, such as "Claude Code" or "Agents, Codex". */
  source: string
  /** The skill's folder. */
  path: string
}>

export type InstalledSkillsSnapshot = Readonly<{
  skills: readonly InstalledSkill[]
  observedAt: string
}>

export const INSTALLED_SKILLS_MAX = 2000

export function decodeInstalledSkillsSnapshot(
  value: unknown,
  path = 'reply.value'
): InstalledSkillsSnapshot {
  const item = record(value, path)
  exactKeys(item, ['skills', 'observedAt'], [], path)
  stringValue(item.observedAt, `${path}.observedAt`, 1, 64)
  if (!Array.isArray(item.skills) || item.skills.length > INSTALLED_SKILLS_MAX)
    fail(`${path}.skills`, `expected an array of at most ${INSTALLED_SKILLS_MAX} items`)
  item.skills.forEach((entry, index) => {
    const at = `${path}.skills[${index}]`
    const skill = record(entry, at)
    exactKeys(skill, ['name', 'source', 'path'], ['description'], at)
    stringValue(skill.name, `${at}.name`, 1, 128)
    stringValue(skill.source, `${at}.source`, 1, 256)
    stringValue(skill.path, `${at}.path`, 1, 4096)
    if (skill.description !== undefined) stringValue(skill.description, `${at}.description`, 0, 512)
  })
  return value as InstalledSkillsSnapshot
}
