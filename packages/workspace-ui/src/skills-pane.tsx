import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  CatalogDetail,
  CatalogDetailSection,
} from '@adea-ai/ui/components/composites/catalog-browser'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { ArrowLeft, ChevronRight, Globe, RefreshCw } from '@lucide/solid'
import type { InstalledSkill } from '@adea-ai/types/dev-runtime'
import { For, Show, createMemo, createSignal } from 'solid-js'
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

type OpenedSkill = Readonly<{ skill: InstalledSkill; group: string }>

function SkillIcon(props: { group: string }) {
  return (
    <Show when={props.group !== GLOBAL_GROUP} fallback={<Globe aria-hidden="true" />}>
      <HarnessMark harnessId={skillGroupHarnessId(props.group)} name={props.group} />
    </Show>
  )
}

/** One skill, abbreviated: its name and the first lines of what it does. */
function SkillCard(props: { skill: InstalledSkill; group: string; onOpen: () => void }) {
  return (
    <div role="listitem" class="min-w-0">
      <Button
        variant="outline"
        size="lg"
        data-skill-card={props.skill.name}
        title={props.skill.path}
        // `h-full!` keeps the cards in a row one height; the size's fixed control height would
        // otherwise clamp the two description lines.
        class="h-full! w-full min-w-0 items-start justify-start whitespace-normal"
        onClick={() => props.onOpen()}
      >
        <span class="mt-2.5 shrink-0">
          <SkillIcon group={props.group} />
        </span>
        <span class="my-2 flex min-w-0 flex-1 flex-col gap-1 text-left">
          <strong class="min-w-0 truncate">{props.skill.name}</strong>
          <Show when={props.skill.description}>
            <span class="line-clamp-2 min-w-0 text-xs font-normal text-muted-foreground">
              {props.skill.description}
            </span>
          </Show>
        </span>
        <ChevronRight class="mt-2.5" aria-hidden="true" />
      </Button>
    </div>
  )
}

/** One skill in full, with where it lives. */
function SkillDetail(props: OpenedSkill & { onBack: () => void }) {
  return (
    <div class="grid min-w-0 gap-2" data-skill-detail={props.skill.name}>
      <div>
        <Button
          ref={(button) => queueMicrotask(() => button.focus())}
          variant="ghost"
          size="sm"
          onClick={() => props.onBack()}
        >
          <ArrowLeft data-icon="inline-start" aria-hidden="true" />
          Back to skills
        </Button>
      </div>
      <CatalogDetail
        title={props.skill.name}
        description={props.skill.description ?? ''}
        category={props.group}
        publisher={props.skill.source}
        publishedByLabel={(source) => `From ${source}`}
        leading={<SkillIcon group={props.group} />}
      >
        <CatalogDetailSection title="Location">
          <code class="text-xs break-all">{props.skill.path}</code>
        </CatalogDetailSection>
      </CatalogDetail>
    </div>
  )
}

export default function SkillsPane(props: { read: InstalledSkillsReader }) {
  // The scan, read beside the pane rather than through a Loading boundary: a rescan keeps the
  // skills it last found on screen and only disables its button.
  const [skills, setSkills] = createSignal<
    Readonly<{ loading: boolean; error?: unknown; latest?: readonly InstalledSkill[] }>
  >({ loading: true })
  let scans = 0
  const scan = () => {
    const order = ++scans
    props.read().then(
      (latest) => {
        if (order === scans) setSkills({ loading: false, latest })
      },
      (error: unknown) => {
        if (order === scans) setSkills((previous) => ({ ...previous, loading: false, error }))
      }
    )
  }
  const refetch = () => {
    setSkills((previous) => ({ loading: true, latest: previous.latest }))
    scan()
  }
  scan()
  // Global is always the first tab, even with nothing in the shared folder, and the one shown
  // first; each harness with skills of its own follows with its mark.
  const groups = createMemo<SkillGroup[]>(() => {
    const grouped = groupInstalledSkills(skills().latest ?? [])
    return grouped[0]?.title === GLOBAL_GROUP
      ? grouped
      : [{ title: GLOBAL_GROUP, skills: [] }, ...grouped]
  })
  const [picked, setPicked] = createSignal(GLOBAL_GROUP)
  // The skill opened in full; the grid shows each one abbreviated.
  const [opened, setOpened] = createSignal<OpenedSkill>()
  // A rescan that drops the picked harness's last skill falls back to Global.
  const tab = () => (groups().some((group) => group.title === picked()) ? picked() : GLOBAL_GROUP)
  const rescan = () => (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Rescan"
      aria-label="Rescan installed skills"
      disabled={skills().loading}
      onClick={() => void refetch()}
    >
      <RefreshCw aria-hidden="true" />
    </ActionButton>
  )
  return (
    <Show when={!skills().error && (skills().loading || skills().latest !== undefined)}>
      <Show
        when={skills().latest}
        fallback={<EmptyDescription role="status">Loading skills…</EmptyDescription>}
      >
        <Show
          when={opened()}
          fallback={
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
                        <SkillIcon group={group.title} />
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
                  <TabsContent value={group.title} data-skill-group={group.title}>
                    <Show
                      when={group.skills.length > 0}
                      fallback={
                        <EmptyDescription role="status">
                          {skills().latest!.length === 0
                            ? 'No skills installed.'
                            : 'No skills shared by every harness.'}
                        </EmptyDescription>
                      }
                    >
                      <div
                        role="list"
                        aria-label={`${group.title} skills`}
                        class="grid min-w-0 auto-rows-fr grid-cols-1 gap-2 md:grid-cols-2"
                      >
                        <For each={group.skills}>
                          {(skill) => (
                            <SkillCard
                              skill={skill}
                              group={group.title}
                              onOpen={() => setOpened({ skill, group: group.title })}
                            />
                          )}
                        </For>
                      </div>
                    </Show>
                  </TabsContent>
                )}
              </For>
            </Tabs>
          }
        >
          {(open) => <SkillDetail {...open()} onBack={() => setOpened(undefined)} />}
        </Show>
      </Show>
    </Show>
  )
}
