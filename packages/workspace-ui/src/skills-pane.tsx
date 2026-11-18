import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Globe, RefreshCw } from 'lucide-solid'
import type { InstalledSkill } from '@adea-ai/types/dev-runtime'
import { For, Show, createMemo, createResource, createSignal } from 'solid-js'
import { HarnessMark } from './harness-mark'

export type InstalledSkillsReader = () => Promise<readonly InstalledSkill[] | undefined>

/** The shared skills folder every harness reads. */
const GLOBAL_SOURCE = 'Agents'
const GLOBAL_GROUP = 'Global'

/** The harness id behind each skills folder's name, for its mark on the tab. */
const HARNESS_IDS: Readonly<Record<string, string>> = {
  'Claude Code': 'claude-code',
  Codex: 'codex',
  OpenCode: 'opencode',
  Cursor: 'cursor',
  Gemini: 'gemini',
  Pi: 'pi',
  Amp: 'amp',
  Goose: 'goose',
  Copilot: 'copilot',
  Droid: 'droid',
  Windsurf: 'windsurf',
  Kilo: 'kilo',
  Hermes: 'hermes',
}

/** The harness id a group's title names; an unknown folder name is used as it is. */
export function skillGroupHarnessId(title: string): string {
  return HARNESS_IDS[title] ?? title.toLocaleLowerCase()
}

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
  // Global is always the first tab, even with nothing in the shared folder, and the one shown
  // first; each harness with skills of its own follows with its mark.
  const groups = createMemo<SkillGroup[]>(() => {
    const grouped = groupInstalledSkills(skills.latest ?? [])
    return grouped[0]?.title === GLOBAL_GROUP
      ? grouped
      : [{ title: GLOBAL_GROUP, skills: [] }, ...grouped]
  })
  const [picked, setPicked] = createSignal(GLOBAL_GROUP)
  // A rescan that drops the picked harness's last skill falls back to Global.
  const tab = () => (groups().some((group) => group.title === picked()) ? picked() : GLOBAL_GROUP)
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
        <Tabs value={tab()} onChange={setPicked}>
          <div class="flex min-w-0 items-center gap-2">
            <TabsList scrollable aria-label="Skills by harness" class="min-w-0 flex-1">
              <For each={groups()}>
                {(group) => (
                  <TabsTrigger
                    value={group.title}
                    aria-label={`${group.title}, ${group.skills.length}`}
                    title={group.title}
                    data-skill-tab={group.title}
                  >
                    <Show
                      when={group.title !== GLOBAL_GROUP}
                      fallback={<Globe aria-hidden="true" />}
                    >
                      <HarnessMark
                        harnessId={skillGroupHarnessId(group.title)}
                        name={group.title}
                      />
                    </Show>
                    <span class="text-xs text-muted-foreground tabular-nums" aria-hidden="true">
                      {group.skills.length}
                    </span>
                  </TabsTrigger>
                )}
              </For>
            </TabsList>
            {rescan()}
          </div>
          <For each={groups()}>
            {(group) => (
              <TabsContent value={group.title}>
                <SettingsSection title={group.title} data-skill-group={group.title}>
                  <Show
                    when={group.skills.length > 0}
                    fallback={
                      <EmptyDescription role="status">
                        {skills.latest!.length === 0
                          ? 'No skills installed.'
                          : 'No skills shared by every harness.'}
                      </EmptyDescription>
                    }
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
                  </Show>
                </SettingsSection>
              </TabsContent>
            )}
          </For>
        </Tabs>
      </Show>
    </Show>
  )
}
