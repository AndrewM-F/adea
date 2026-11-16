import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { RefreshCw } from 'lucide-solid'
import type { InstalledSkill } from '@adea-ai/types/dev-runtime'
import { For, Show, createResource } from 'solid-js'

export type InstalledSkillsReader = () => Promise<readonly InstalledSkill[] | undefined>

/** The shared skills folder every harness reads. */
const GLOBAL_SOURCE = 'Agents'
const GLOBAL_GROUP = 'Global'

export type SkillGroup = Readonly<{ title: string; skills: readonly InstalledSkill[] }>

/** The harness a source names: plugin skills belong to their harness. */
const harnessOf = (source: string) => source.replace(/ plugins$/u, '')

/**
 * Skills by who reads them: the shared folder first as Global, then each harness. A skill linked
 * into several harnesses from the shared folder is Global; one name seen twice in a group (two
 * plugin versions, a copy beside a link) is listed once.
 */
export function groupInstalledSkills(skills: readonly InstalledSkill[]): SkillGroup[] {
  const groups = new Map<string, Map<string, InstalledSkill>>()
  for (const skill of skills) {
    const sources = skill.source
      .split(',')
      .map((source) => source.trim())
      .filter(Boolean)
    const title = sources.includes(GLOBAL_SOURCE)
      ? GLOBAL_GROUP
      : harnessOf(sources[0] ?? GLOBAL_SOURCE)
    const group = groups.get(title) ?? new Map<string, InstalledSkill>()
    const key = skill.name.toLocaleLowerCase()
    if (!group.has(key)) group.set(key, skill)
    groups.set(title, group)
  }
  return [...groups.entries()]
    .map(([title, group]) => ({
      title,
      skills: [...group.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
    }))
    .toSorted((a, b) =>
      a.title === GLOBAL_GROUP ? -1 : b.title === GLOBAL_GROUP ? 1 : a.title.localeCompare(b.title)
    )
}

export default function SkillsPane(props: { read: InstalledSkillsReader }) {
  const [skills, { refetch }] = createResource(() => props.read())
  const groups = () => groupInstalledSkills(skills.latest ?? [])
  const rescan = () => (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Rescan"
      aria-label="Rescan installed skills"
      disabled={skills.loading}
      onClick={() => void refetch()}
    >
      <RefreshCw aria-hidden="true" />
    </ActionButton>
  )
  return (
    <Show when={!skills.error && (skills.loading || skills.latest !== undefined)}>
      <Show
        when={skills.latest}
        fallback={<EmptyDescription role="status">Loading skills…</EmptyDescription>}
      >
        <Show
          when={groups().length > 0}
          fallback={
            <SettingsSection title="Skills" action={rescan()}>
              <EmptyDescription role="status">No skills installed.</EmptyDescription>
            </SettingsSection>
          }
        >
          <For each={groups()}>
            {(group, index) => (
              <SettingsSection
                title={`${group.title} · ${group.skills.length}`}
                data-skill-group={group.title}
                // One rescan for the page, on the first group.
                action={index() === 0 ? rescan() : undefined}
              >
                <For each={group.skills}>
                  {(skill) => (
                    <SettingsRow
                      label={skill.name}
                      description={skill.description}
                      title={skill.path}
                    />
                  )}
                </For>
              </SettingsSection>
            )}
          </For>
        </Show>
      </Show>
    </Show>
  )
}
