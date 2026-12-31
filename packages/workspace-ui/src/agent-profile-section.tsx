// An Agent's Profile and Skills, in its Customize dialog (#437): the person's own instructions for
// it, an optional model and effort, the machine it runs on, and the skills turned on for it out of
// those installed. Every change is previewed (what the agent would run with, what it inherits, and
// what is missing or changed) before it can be saved, and the save is exactly that preview, over
// the revision the dialog opened. Shown only for an Agent with `profileSettings`.
import type {
  ApiAgentProfileDraft,
  ApiAgentProfilePreview,
  ApiAgentProfileSaveInput,
  ApiAgentProfileView,
  ApiAgentSkillState,
} from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import type { AgentSummary } from '@adea-ai/types'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { focusWhenDrawn, keepFocus, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import {
  affectedLine,
  draftChanged,
  draftOfSettings,
  draftOnto,
  effectiveLines,
  effortChoices,
  modelChoices,
  modelKey,
  modelOfKey,
  runsOnChoices,
  runsOnKey,
  runsOnOfKey,
  type AgentProfileChoice,
} from './agent-profile-model'

/** The longest set of instructions one Agent keeps, as the store bounds it. */
export const AGENT_INSTRUCTIONS_MAX = 2_000
/** The most skills one Agent has on, as the store bounds it. */
const AGENT_SKILLS_MAX = 24
/** How long the draft rests before it is previewed. */
const PREVIEW_DELAY_MS = 300
const NO_RENEW_SKILL_IDS: readonly string[] = []

type ProfileSkillRow = Readonly<{
  id: string
  name: string
  description?: string
  state: 'ready' | 'invalid' | 'missing'
}>

const sameChoices = (
  left: readonly AgentProfileChoice[],
  right: readonly AgentProfileChoice[]
): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const before = left[index]!
    const after = right[index]!
    if (
      before.value !== after.value ||
      before.label !== after.label ||
      before.detail !== after.detail
    )
      return false
  }
  return true
}

const sameSkillRows = (
  left: readonly ProfileSkillRow[],
  right: readonly ProfileSkillRow[]
): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const before = left[index]!
    const after = right[index]!
    if (
      before.id !== after.id ||
      before.name !== after.name ||
      before.description !== after.description ||
      before.state !== after.state
    )
      return false
  }
  return true
}

const sameIds = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameSet<Value>(left: ReadonlySet<Value>, right: ReadonlySet<Value>): boolean {
  if (left.size !== right.size) return false
  for (const value of left) if (!right.has(value)) return false
  return true
}

function sameMap<Key, Value>(
  left: ReadonlyMap<Key, Value>,
  right: ReadonlyMap<Key, Value>
): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) if (!right.has(key) || right.get(key) !== value) return false
  return true
}

/** What the section needs of the workspace's client. */
export type AgentProfileService = Readonly<{
  read(agentId: string): Promise<ApiAgentProfileView>
  preview(agentId: string, draft: ApiAgentProfileDraft): Promise<ApiAgentProfilePreview>
  save(agentId: string, input: ApiAgentProfileSaveInput): Promise<ApiAgentProfileView>
}>

const codeOf = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined

export function AgentProfileSection(props: {
  agent: AgentSummary
  service: AgentProfileService
  /** Hands the form around this section a check for edits it has not saved yet. */
  onUnsaved?: (check: () => boolean) => void
}) {
  const [view, setView] = createSignal<ApiAgentProfileView>()
  const [draft, setDraft] = createSignal<ApiAgentProfileDraft>()
  const [preview, setPreview] = createSignal<ApiAgentProfilePreview>()
  const [previewing, setPreviewing] = createSignal(false)
  const [saving, setSavingSignal] = createSignal(false)
  const dirty = createMemo(() => {
    const current = draft()
    const saved = view()
    return Boolean(current && saved && draftChanged(current, saved.settings))
  })
  let profile: HTMLElement | undefined
  // Save and Discard leave with the preview they stand in: focus goes back to the settings.
  const firstSetting = () =>
    profile?.querySelector<HTMLElement>('button:not(:disabled), textarea:not([aria-hidden])')
  const setSaving = keepFocusWhile(setSavingSignal, firstSetting)
  /** Try again leaves while it runs: Save, the settings or the next Try again have focus after. */
  const retry = (run: () => Promise<void>) => {
    const restoreFocus = keepFocus(
      () =>
        document.querySelector<HTMLElement>('[data-profile-retry]') ??
        document.querySelector<HTMLElement>('[data-profile-save]:not(:disabled)') ??
        firstSetting()
    )
    void run().then(restoreFocus)
  }
  // A read or a preview that failed offers another try instead of loading forever.
  const [unread, setUnread] = createSignal(false)
  const [previewFailed, setPreviewFailed] = createSignal(false)
  const [managing, setManaging] = createSignal(false)
  let alive = true
  let timer: ReturnType<typeof setTimeout> | undefined
  // Only the newest preview counts: an older answer that arrives late is dropped.
  let previewRequest = 0
  onCleanup(() => {
    alive = false
    if (timer) clearTimeout(timer)
  })

  const load = async () => {
    setUnread(false)
    try {
      const next = await props.service.read(props.agent.id)
      if (!alive) return
      setView(next)
      setDraft(draftOfSettings(next.settings))
      setPreview(undefined)
    } catch {
      if (!alive) return
      setUnread(true)
      notifyError('Profile could not be loaded. Try again.', { key: 'agent-profile' })
    }
  }
  onSettled(() => {
    props.onUnsaved?.(dirty)
    void load()
  })

  const runPreview = async () => {
    const current = draft()
    if (!current) return
    const request = ++previewRequest
    setPreviewing(true)
    setPreviewFailed(false)
    try {
      const next = await props.service.preview(props.agent.id, current)
      if (alive && request === previewRequest) setPreview(next)
    } catch (error) {
      if (!alive || request !== previewRequest) return
      setPreview(undefined)
      setPreviewFailed(true)
      const code = codeOf(error)
      notifyError(
        code === 'skill_not_installed' || code === 'skill_out_of_scope'
          ? 'That skill isn’t installed here.'
          : 'Couldn’t preview these settings. Try again.',
        { key: 'agent-profile' }
      )
    } finally {
      if (alive && request === previewRequest) setPreviewing(false)
    }
  }

  const schedulePreview = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void runPreview(), PREVIEW_DELAY_MS)
  }

  const change = (patch: Partial<ApiAgentProfileDraft>) => {
    const current = draft()
    if (!current) return
    const next = { ...current, ...patch }
    setDraft(next)
    setPreview(undefined)
    setPreviewFailed(false)
    previewRequest++
    if (timer) clearTimeout(timer)
    const saved = view()
    if (saved && !draftChanged(next, saved.settings)) return
    schedulePreview()
  }

  /** Someone else saved first: theirs is read, and what the person changed is kept on top of it. */
  const takeLatest = async (saved: ApiAgentProfileView) => {
    const next = await props.service.read(props.agent.id).catch(() => undefined)
    if (!alive) return
    const typed = draft()
    if (!next || !typed) {
      notifyError('These settings changed elsewhere. Try saving again.', { key: 'agent-profile' })
      return
    }
    const kept = draftOnto(typed, saved.settings, next.settings)
    const changed = draftChanged(kept, next.settings)
    setView(next)
    setDraft(changed ? kept : draftOfSettings(next.settings))
    setPreview(undefined)
    notifyError(
      changed
        ? 'These settings changed elsewhere. Your changes are kept: check them, then save again.'
        : 'These settings changed elsewhere. Showing the latest.',
      { key: 'agent-profile' }
    )
    if (changed) schedulePreview()
  }

  const save = async () => {
    const current = draft()
    const shown = preview()
    const saved = view()
    if (!current || !shown || !saved) return
    setSaving(true)
    try {
      const next = await props.service.save(props.agent.id, {
        expectedRevision: saved.revision,
        draft: current,
        previewDigest: shown.previewDigest,
      })
      if (!alive) return
      setView(next)
      setPreview(undefined)
      const typed = draft()
      if (typed && typed !== current) {
        // Changed while this was saving: that is kept, unsaved, and previewed over what was saved.
        const renewed = new Set(current.renewSkillIds ?? [])
        const kept = {
          ...typed,
          renewSkillIds: (typed.renewSkillIds ?? []).filter((id) => !renewed.has(id)),
        }
        setDraft(kept)
        previewRequest++
        if (timer) clearTimeout(timer)
        if (draftChanged(kept, next.settings)) schedulePreview()
      } else setDraft(draftOfSettings(next.settings))
      notifySuccess(`${props.agent.name}'s profile was saved`, { key: 'agent-profile' })
    } catch (error) {
      if (!alive) return
      const code = codeOf(error)
      if (code === 'agent_profile_conflict') {
        await takeLatest(saved)
      } else if (code === 'agent_profile_preview_stale') {
        notifyError('Something changed since the preview. Check it again.', {
          key: 'agent-profile',
        })
        await runPreview()
      } else notifyError('Profile could not be saved. Try again.', { key: 'agent-profile' })
    } finally {
      if (alive) setSaving(false)
    }
  }

  const toggleSkill = (id: string, on: boolean) => {
    const current = draft()
    if (!current) return
    if (on && !current.skillIds.includes(id) && current.skillIds.length >= AGENT_SKILLS_MAX) {
      notifyError(`${props.agent.name} can have up to ${AGENT_SKILLS_MAX} skills on.`, {
        key: 'agent-profile',
        description: 'Turn one off first.',
      })
      return
    }
    const skillIds = on
      ? [...current.skillIds.filter((entry) => entry !== id), id]
      : current.skillIds.filter((entry) => entry !== id)
    const renewSkillIds = (current.renewSkillIds ?? []).filter((entry) => entry !== id || on)
    change({ skillIds, renewSkillIds })
  }

  const renewSkill = (id: string) => {
    const current = draft()
    if (!current) return
    change({ renewSkillIds: [...new Set([...(current.renewSkillIds ?? []), id])] })
  }

  return (
    <Show
      when={draft() && view()}
      fallback={
        <Show
          when={unread()}
          fallback={<LoadingSkeleton label="Loading profile" shape="lines" count={3} />}
        >
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-profile-retry
              onClick={() => retry(load)}
            >
              Try again
            </Button>
          </div>
        </Show>
      }
    >
      {(loaded) => {
        const options = () => loaded().options
        const settings = () => loaded().settings
        const current = () => draft() ?? draftOfSettings(loaded().settings)
        const skillIndex = createMemo(
          (previous?: { optionIds: ReadonlySet<string>; names: ReadonlyMap<string, string> }) => {
            const optionIds = new Set<string>()
            const names = new Map<string, string>()
            for (const skill of options().skills) {
              if (!optionIds.has(skill.id)) optionIds.add(skill.id)
              if (!names.has(skill.id)) names.set(skill.id, skill.name)
            }
            for (const skill of settings().skills) {
              if (!names.has(skill.id)) names.set(skill.id, skill.name)
            }
            if (
              previous &&
              sameSet(previous.optionIds, optionIds) &&
              sameMap(previous.names, names)
            )
              return previous
            return { optionIds, names }
          }
        )
        // A saved skill that was uninstalled since is still on, so it is listed to be turned off.
        const listed = createMemo((previous?: readonly ProfileSkillRow[]) => {
          const optionIds = skillIndex().optionIds
          const rows: ProfileSkillRow[] = [...options().skills]
          for (const skill of settings().skills) {
            if (!optionIds.has(skill.id))
              rows.push({
                id: skill.id,
                name: skill.name,
                state: 'missing',
                description: 'Not installed',
              })
          }
          if (previous && sameSkillRows(previous, rows)) return previous
          return rows
        })
        const draftSkillIds = createMemo((previous?: readonly string[]) => {
          const next = current().skillIds
          return previous && sameIds(previous, next) ? previous : next
        })
        const draftSkillIdSet = createMemo(() => new Set(draftSkillIds()))
        const renewSkillIds = createMemo((previous?: readonly string[]) => {
          const next = current().renewSkillIds ?? NO_RENEW_SKILL_IDS
          return previous && sameIds(previous, next) ? previous : next
        })
        const renewSkillIdSet = createMemo(() => new Set(renewSkillIds()))
        const turnedOn = createMemo(() => {
          const names = skillIndex().names
          return draftSkillIds().map((id) => ({ id, name: names.get(id) ?? id }))
        })
        const skillStates = createMemo((previous?: ReadonlyMap<string, ApiAgentSkillState>) => {
          const source = preview()?.effective ?? loaded().effective
          const states = new Map<string, ApiAgentSkillState>()
          for (const skill of source.skills) {
            if (!states.has(skill.id)) states.set(skill.id, skill.state)
          }
          if (previous && sameMap(previous, states)) return previous
          return states
        })
        const skillState = (id: string) => skillStates().get(id)
        const currentModel = createMemo(() => current().model)
        const currentEffort = createMemo(() => current().effort)
        const currentRunsOn = createMemo(() => current().runsOn)
        const selectedModelKey = createMemo(() => modelKey(currentModel()))
        const selectedEffort = createMemo(() => currentEffort() ?? '')
        const selectedRunsOnKey = createMemo(() => runsOnKey(currentRunsOn()))
        const modelChoiceList = createMemo(
          (previous?: readonly AgentProfileChoice[]): readonly AgentProfileChoice[] => {
            const next = modelChoices(options(), settings().model)
            return previous && sameChoices(previous, next) ? previous : next
          }
        )
        const effortChoiceList = createMemo(
          (previous?: readonly AgentProfileChoice[]): readonly AgentProfileChoice[] => {
            const next = effortChoices(options(), selectedModelKey(), settings().effort)
            return previous && sameChoices(previous, next) ? previous : next
          }
        )
        const runsOnChoiceList = createMemo(
          (previous?: readonly AgentProfileChoice[]): readonly AgentProfileChoice[] => {
            const next = runsOnChoices(options(), settings().runsOn)
            return previous && sameChoices(previous, next) ? previous : next
          }
        )
        return (
          <div class="flex min-w-0 flex-col gap-4">
            <section
              ref={(element) => (profile = element)}
              class="flex min-w-0 flex-col gap-3"
              aria-label={`${props.agent.name}'s profile`}
            >
              <h3 class="text-sm font-medium">Profile</h3>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
                <ProfileSelect
                  label="Model"
                  choices={modelChoiceList()}
                  value={selectedModelKey()}
                  onChange={(value) => {
                    const model = modelOfKey(value)
                    // An effort the new model cannot run at goes back to Auto.
                    const levels = effortChoices(options(), value, null)
                    const effort = currentEffort()
                    change({
                      model,
                      effort:
                        effort && levels.some((choice) => choice.value === effort) ? effort : null,
                    })
                  }}
                />
                <ProfileSelect
                  label="Effort"
                  choices={effortChoiceList()}
                  value={selectedEffort()}
                  onChange={(value) =>
                    change({ effort: (value || null) as ApiModelThinkingLevel | null })
                  }
                />
                <ProfileSelect
                  label="Runs on"
                  choices={runsOnChoiceList()}
                  value={selectedRunsOnKey()}
                  onChange={(value) => change({ runsOn: runsOnOfKey(value) })}
                />
              </div>
              <p class="text-xs text-muted-foreground">
                Higher effort uses your budget faster. New tasks use these settings; running tasks
                keep theirs.
              </p>
              <FormField label="Instructions">
                <Textarea
                  rows={3}
                  maxlength={AGENT_INSTRUCTIONS_MAX}
                  value={current().instructions ?? ''}
                  placeholder={`How ${props.agent.name} should work, in every chat`}
                  onInput={(event) => change({ instructions: event.currentTarget.value || null })}
                />
              </FormField>
            </section>
            <section
              class="flex min-w-0 flex-col gap-2"
              aria-label={`Skills on for ${props.agent.name}`}
            >
              <div class="flex min-w-0 items-center gap-2">
                <h3 class="min-w-0 flex-1 truncate text-sm font-medium">
                  {`Skills on for ${props.agent.name} · ${draftSkillIds().length} of ${options().skills.length} installed`}
                </h3>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={managing() ? 'true' : 'false'}
                  disabled={!options().skillsAvailable}
                  onClick={() => void setManaging(!managing())}
                >
                  {managing() ? 'Done' : 'Manage'}
                </Button>
              </div>
              <Show when={!managing() && turnedOn().length}>
                <div class="flex flex-wrap gap-1.5">
                  <For each={turnedOn()}>
                    {(skill) => {
                      const variant = (): 'warning' | 'secondary' => {
                        const state = skillState(skill.id)
                        return state && state !== 'on' ? 'warning' : 'secondary'
                      }
                      return <Badge variant={variant()}>{skill.name}</Badge>
                    }}
                  </For>
                </div>
              </Show>
              <Show when={managing()}>
                <ItemGroup>
                  <For each={listed()}>
                    {(skill) => {
                      let actions: HTMLDivElement | undefined
                      const on = () => draftSkillIdSet().has(skill.id)
                      const changed = () =>
                        on() &&
                        skillState(skill.id) === 'changed' &&
                        !renewSkillIdSet().has(skill.id)
                      return (
                        <ItemGroupEntry
                          stackTrailing={changed()}
                          trailing={
                            <div
                              ref={(element) => (actions = element)}
                              class="flex items-center gap-2"
                            >
                              <Show when={changed()}>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  aria-label={`Use new version of ${skill.name}`}
                                  onClick={() => {
                                    renewSkill(skill.id)
                                    focusWhenDrawn(() =>
                                      actions?.querySelector<HTMLElement>('[role="switch"]')
                                    )
                                  }}
                                >
                                  Use new version
                                </Button>
                              </Show>
                              <Switch
                                checked={on()}
                                disabled={skill.state === 'invalid' && !on()}
                                onChange={(checked: boolean) => toggleSkill(skill.id, checked)}
                                aria-label={`${skill.name} on for ${props.agent.name}`}
                                children={false}
                              />
                            </div>
                          }
                        >
                          <div class="flex min-w-0 flex-col">
                            <span class="truncate text-sm">{skill.name}</span>
                            <Show
                              when={
                                changed() ? 'Changed since you turned it on' : skill.description
                              }
                            >
                              {(text) => (
                                <span class="truncate text-xs text-muted-foreground">{text()}</span>
                              )}
                            </Show>
                          </div>
                        </ItemGroupEntry>
                      )
                    }}
                  </For>
                </ItemGroup>
              </Show>
            </section>
            <Show when={dirty()}>
              <section
                class="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3"
                aria-label="Preview"
                aria-busy={previewing() ? 'true' : 'false'}
              >
                <h3 class="text-sm font-medium">Before you save</h3>
                <Show
                  when={preview()}
                  fallback={
                    <Show
                      when={previewFailed()}
                      fallback={
                        <LoadingSkeleton label="Checking these settings" shape="lines" count={2} />
                      }
                    >
                      <div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-profile-retry
                          onClick={() => retry(runPreview)}
                        >
                          Try again
                        </Button>
                      </div>
                    </Show>
                  }
                >
                  {(shown) => {
                    const lines = createMemo(() => effectiveLines(shown().effective))
                    const affected = createMemo(() => affectedLine(shown().affected))
                    return (
                      <>
                        <dl class="flex min-w-0 flex-col gap-1 text-sm">
                          <For each={lines()}>
                            {(line) => (
                              <div class="flex min-w-0 gap-3">
                                <dt class="w-20 shrink-0 whitespace-nowrap text-muted-foreground">
                                  {line.label}
                                </dt>
                                <dd
                                  class={['min-w-0 truncate', { 'text-destructive': line.problem }]}
                                >
                                  {line.value}
                                </dd>
                              </div>
                            )}
                          </For>
                        </dl>
                        <p class="text-xs text-muted-foreground">{affected()}</p>
                      </>
                    )
                  }}
                </Show>
                <div class="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    data-profile-save
                    disabled={!preview() || saving()}
                    onClick={() => void save()}
                  >
                    <Show when={saving()}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    Save profile
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving()}
                    onClick={() => {
                      previewRequest++
                      if (timer) clearTimeout(timer)
                      setDraft(draftOfSettings(settings()))
                      setPreview(undefined)
                      focusWhenDrawn(firstSetting)
                    }}
                  >
                    Discard
                  </Button>
                </div>
              </section>
            </Show>
          </div>
        )
      }}
    </Show>
  )
}

function ProfileSelect(props: {
  label: string
  choices: readonly AgentProfileChoice[]
  value: string
  onChange: (value: string) => void
}) {
  const selected = () =>
    props.choices.find((choice) => choice.value === props.value) ?? props.choices[0]!
  return (
    <FormField label={props.label}>
      <Select<AgentProfileChoice>
        options={props.choices}
        value={selected()}
        onChange={(choice) => choice && props.onChange(choice.value)}
        optionValue="value"
        optionTextValue="label"
        itemComponent={(item) => (
          <SelectItem item={item.item} class="[&>div]:min-w-0">
            <span class="flex min-w-0 items-baseline gap-2">
              <span class="max-w-full shrink-0 truncate">{item.item.rawValue.label}</span>
              <Show when={item.item.rawValue.detail}>
                <span class="min-w-0 truncate text-xs text-muted-foreground">
                  {item.item.rawValue.detail}
                </span>
              </Show>
            </span>
          </SelectItem>
        )}
      >
        <SelectTrigger class="w-full" aria-label={props.label}>
          <SelectValue>
            {(state) => {
              const choice = () => state.selectedOption() as AgentProfileChoice
              return (
                <span class="flex min-w-0 items-baseline gap-2">
                  <span class="max-w-full shrink-0 truncate">{choice().label}</span>
                  <Show when={choice().detail}>
                    <span class="min-w-0 truncate text-xs text-muted-foreground">
                      {choice().detail}
                    </span>
                  </Show>
                </span>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent />
      </Select>
    </FormField>
  )
}
