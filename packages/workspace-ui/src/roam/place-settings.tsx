// Settings for one Pi Roam place: all projects, one project, or one chat. Everything shown is what
// is in effect there, with where it comes from. What the person may not change is shown, not offered.
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamMovePreview,
  RoamPlace,
  RoamPlaceDefaults,
  RoamPlaceOps,
  RoamPlaceSettings,
  RoamPlaceTools,
  RoamPlaceTree,
  RoamUnavailable,
} from '@adea-ai/types/roam/places'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamPins, RoamPreferenceOps } from '@adea-ai/types/roam/preferences'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { chooseRoamPlace, chosenRoamPlace, subscribeRoamPlace } from './place-link'
import {
  isRoamChat,
  isRoamRoot,
  otherRoamSettings,
  roamMoveConsequences,
  roamMoveTargets,
  roamOriginText,
  roamPlaceName,
  roamPlaceOptions,
  roamPlacePath,
  roamRefusalText,
  roamToolSetText,
  roamToolText,
} from './place-model'
import { modelOf, readRoamChoices, RoamModelControl } from './session-controls'
import { followRoamOp } from './session-follow'
import { createWatched } from './watched'

type Roam = RoamConnection<
  RoamPlaceOps & RoamPreferenceOps & RoamSessionOps & RoamFilesOps & RoamSpendOps
>
/** Runs one change; true once Roam has taken it. A refusal is said in a toast. */
type Change = (work: () => Promise<unknown>) => Promise<boolean>
type Confirm = Readonly<{
  title: string
  lines: readonly string[]
  action: string
  /** Takes something away from the people here. */
  destructive?: true
  run(): Promise<unknown>
}>

export function RoamPlaceSettingsPanel(props: { roam: Roam }) {
  const tree = createWatched<RoamPlaceTree | RoamUnavailable>(() => {
    const { roam } = props
    return (handlers) => roam.watch('places.watch', {}, handlers)
  })
  const places = createMemo((): readonly RoamPlace[] => {
    const event = tree.value()
    return event?.kind === 'places' ? event.places : []
  })
  const [chosen, setChosen] = createSignal(chosenRoamPlace())
  onCleanup(subscribeRoamPlace(() => setChosen(chosenRoamPlace())))
  // A link may name a place that is gone or was never shared; the page then opens the top place.
  const place = createMemo(() => {
    const id = chosen()
    return (
      places().find((each) => each.id === id) ??
      places().find((each) => isRoamRoot(each)) ??
      places()[0]
    )?.id
  })
  return (
    <Show
      when={place()}
      fallback={
        <Show
          when={tree.value() || tree.ended()}
          fallback={<LoadingSkeleton label="Loading projects" count={3} />}
        >
          <SettingsSection title="Project settings">
            <EmptyDescription>
              {tree.ended() ? 'Couldn’t load projects.' : 'No projects are shared with you.'}
            </EmptyDescription>
          </SettingsSection>
        </Show>
      }
    >
      {(id) => <PlacePage roam={props.roam} id={id()} places={places()} />}
    </Show>
  )
}

function PlacePage(props: { roam: Roam; id: string; places: readonly RoamPlace[] }) {
  const settings = createWatched<RoamPlaceSettings | RoamUnavailable>(() => {
    const { roam, id: place } = props
    return (handlers) => roam.watch('places.settings', { place }, handlers)
  })
  const tools = createWatched<RoamPlaceTools | RoamUnavailable>(() => {
    const { roam, id: place } = props
    return (handlers) => roam.watch('placeTools.watch', { place }, handlers)
  })
  const [busy, setBusy] = createSignal(false)
  const [confirm, setConfirm] = createSignal<Confirm>()
  // One change at a time, in the order they were made: a name left by pressing a switch saves first.
  let last: Promise<unknown> = Promise.resolve()
  let waiting = 0
  const change: Change = (work) => {
    waiting += 1
    setBusy(true)
    const done = last.then(work).then(
      () => true,
      (error: unknown) => {
        notifyError(roamRefusalText(error), { key: 'roam-place-settings' })
        return false
      }
    )
    last = done.then(() => {
      waiting -= 1
      if (waiting === 0) setBusy(false)
    })
    return done
  }
  const shown = () => {
    const event = settings.value()
    return event?.kind === 'settings' && event.place.id === props.id ? event : undefined
  }
  const shownTools = () => {
    const event = tools.value()
    return event?.kind === 'tools' ? event : undefined
  }
  const page = {
    get roam() {
      return props.roam
    },
    get places() {
      return props.places
    },
    get busy() {
      return busy()
    },
    change,
    ask: (question: Confirm) => setConfirm(question),
  }
  return (
    <div ref={keepFocus} class="contents">
      <SettingsSection
        title="Project settings"
        help="A project uses the settings of the places above it until you change them here."
      >
        <SettingsRow label="Settings for">
          <NativeSelect
            aria-label="Settings for"
            size="sm"
            value={props.id}
            options={roamPlaceOptions(props.places)}
            onChange={(event) => chooseRoamPlace(event.currentTarget.value)}
          />
        </SettingsRow>
        <Show when={shown()}>{(value) => <GeneralRows {...page} settings={value()} />}</Show>
      </SettingsSection>
      <Show
        when={shown()}
        fallback={
          <Show
            when={settings.value() || settings.ended()}
            fallback={<LoadingSkeleton label="Loading settings" count={4} />}
          >
            <EmptyDescription>These settings aren’t available right now.</EmptyDescription>
          </Show>
        }
      >
        {(value) => (
          <>
            <Show when={value().defaults}>
              {(defaults) => (
                <DefaultsSection {...page} place={value().place.id} defaults={defaults()} />
              )}
            </Show>
            <Show when={shownTools()}>
              {(current) => <ToolsSection {...page} place={value().place.id} tools={current()} />}
            </Show>
            <OtherSection {...page} settings={value()} />
            <Show when={value().can.project && !isRoamChat(value().place)}>
              <NewProjectSection {...page} under={value().place.id} />
            </Show>
            <MoveSection {...page} settings={value()} />
          </>
        )}
      </Show>
      <AlertDialog
        open={confirm() !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirm(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle class="min-w-0">
              <span class="block truncate leading-tight" title={confirm()?.title}>
                {confirm()?.title}
              </span>
            </AlertDialogTitle>
            <AlertDialogDescription as="div">
              <For each={confirm()?.lines ?? []}>{(line) => <p>{line}</p>}</For>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} variant="outline">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              variant={confirm()?.destructive ? 'destructive' : 'default'}
              onClick={() => {
                const question = confirm()
                if (question) void change(question.run)
              }}
            >
              {confirm()?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

type PageProps = {
  roam: Roam
  places: readonly RoamPlace[]
  busy: boolean
  change: Change
  ask(question: Confirm): void
}

/** A text that saves when the field is left or Enter is pressed, and returns if it is refused. */
function SavedText(props: {
  label: string
  value: string
  disabled: boolean
  save(value: string): Promise<boolean>
}) {
  const [draft, setDraft] = createSignal<string | undefined>()
  createEffect(
    () => props.value,
    () => {
      setDraft(undefined)
    }
  )
  const save = async (typed: string) => {
    const text = typed.trim()
    if (text === '' || text === props.value || !(await props.save(text))) setDraft(undefined)
  }
  return (
    <Input
      aria-label={props.label}
      value={draft() ?? props.value}
      maxlength={4096}
      disabled={props.disabled}
      onInput={(event) => setDraft(event.currentTarget.value)}
      onBlur={(event) => void save(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
        else if (event.key === 'Escape' && draft() !== undefined) {
          event.stopPropagation()
          setDraft(undefined)
        }
      }}
    />
  )
}

function GeneralRows(props: PageProps & { settings: RoamPlaceSettings }) {
  const place = () => props.settings.place
  const save = (work: () => Promise<unknown>) => void props.change(work)
  return (
    <>
      <Show when={!isRoamRoot(place())}>
        <SettingsRow label="Name">
          <SavedText
            label="Name"
            value={place().name}
            disabled={!props.settings.can.rename}
            save={(name) => {
              // It can wait behind another change, and the page may show another place by then.
              const { roam } = props
              const { id } = place()
              return props.change(() => roam.call('places.rename', { place: id, name }))
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Use settings from above"
          help="Off, only what is set here applies, and what you turned on here yourself."
        >
          <Switch
            aria-label="Use settings from above"
            checked={place().inherits}
            disabled={props.busy || !props.settings.can.switch}
            onChange={(inherits) =>
              save(() => props.roam.call('places.setInherits', { place: place().id, inherits }))
            }
          />
        </SettingsRow>
      </Show>
      <Show when={isRoamChat(place())}>
        <PinRow {...props} session={place().id} />
      </Show>
      <Show when={place().opensWith}>
        {(view) => (
          <SettingsRow label="Opens with" description={view().id}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={props.busy || !props.settings.can.rename}
              onClick={() =>
                save(() =>
                  props.roam.call('places.setOpensWith', { place: place().id, opensWith: null })
                )
              }
            >
              Use the default view
            </Button>
          </SettingsRow>
        )}
      </Show>
    </>
  )
}

function PinRow(props: PageProps & { session: string }) {
  const pins = createWatched<RoamPins | RoamUnavailable>(() => {
    const { roam } = props
    return (handlers) => roam.watch('preferences.pins', {}, handlers)
  })
  const listed = () => {
    const event = pins.value()
    return event?.kind === 'pins' ? event : undefined
  }
  return (
    <Show when={listed()}>
      {(current) => (
        <SettingsRow label="Pin this chat" help="Only you see your pins, on every device.">
          <Switch
            aria-label="Pin this chat"
            checked={current().sessions.some((each) => each.id === props.session)}
            disabled={props.busy}
            onChange={(pinned) =>
              void props.change(() =>
                props.roam.call('preferences.pin', { session: props.session, pinned })
              )
            }
          />
        </SettingsRow>
      )}
    </Show>
  )
}

function DefaultsSection(props: PageProps & { place: string; defaults: RoamPlaceDefaults }) {
  const value = () => props.defaults.value
  const locked = () => props.busy || !props.defaults.can.edit
  const set = (change: RoamPlaceOps['places.setDefaults']['input']['change']) => {
    // It can wait behind another change, and the page may show another place by then.
    const { place, roam } = props
    const { thing } = props.defaults
    return props.change(() => roam.call('places.setDefaults', { place, thing, change }))
  }
  const choices = readRoamChoices(
    () => props.roam,
    () => undefined
  )
  const spend = followRoamOp<RoamSpendOps, 'spend.watch'>(
    () => props.roam,
    'spend.watch',
    () => ({})
  )
  /** Its provider was removed or no longer has it. At the spend cap Roam hides providers. */
  const modelGone = () =>
    value().model !== null &&
    choices.models()?.complete === true &&
    spend.value()?.state === 'open' &&
    !modelOf(choices.models(), value().model)
  const folder = () => {
    const { location } = value()
    return location?.kind === 'folder' ? location.location : undefined
  }
  return (
    <SettingsSection
      title="New chats"
      {...(props.defaults.source === 'above'
        ? { description: `${roamOriginText(props.defaults.from, props.places)}.` }
        : {})}
      {...openOrigin(props.defaults, props.places)}
    >
      <SettingsRow
        label="Model"
        description={
          modelGone()
            ? 'It is no longer available. Choose another one.'
            : value().model
              ? undefined
              : 'Chosen in each chat'
        }
      >
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Show when={value().model || props.defaults.can.edit}>
            <RoamModelControl
              choices={choices}
              value={value().model}
              spend={spend.value()}
              onChange={props.defaults.can.edit ? (model) => void set({ model }) : undefined}
            />
          </Show>
          <Show when={value().model && props.defaults.can.edit}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked()}
              onClick={() => void set({ model: null })}
            >
              Choose in each chat
            </Button>
          </Show>
        </div>
      </SettingsRow>
      <Show
        when={folder()}
        fallback={<SettingsRow label="Folder" description="A new empty folder for each chat" />}
      >
        {(location) => (
          <SettingsRow label="Folder">
            <SavedText
              label="Folder"
              value={location().folder}
              disabled={!props.defaults.can.edit}
              save={(path) =>
                set({
                  location: {
                    kind: 'folder',
                    location: { machine: location().machine, folder: path },
                  },
                })
              }
            />
          </SettingsRow>
        )}
      </Show>
      <SettingsRow
        label="Share new chats"
        help="People who can see the places above can see new chats here."
      >
        <Switch
          aria-label="Share new chats"
          checked={value().shared}
          disabled={locked()}
          onChange={(shared) => void set({ shared })}
        />
      </SettingsRow>
    </SettingsSection>
  )
}

/** The way to the place a setting is made at, when the person can open it. */
function openOrigin(
  setting: Readonly<{ from: Readonly<{ id: string }> | null }>,
  places: readonly RoamPlace[]
) {
  const origin = places.find((each) => each.id === setting.from?.id)
  if (!origin) return {}
  return {
    action: (
      <Button type="button" variant="ghost" size="sm" onClick={() => chooseRoamPlace(origin.id)}>
        Open {roamPlaceName(origin)}
      </Button>
    ),
  }
}

function ToolsSection(props: PageProps & { place: string; tools: RoamPlaceTools }) {
  return (
    <For each={props.tools.sets} keyed={(set) => set.set}>
      {(set) => (
        <SettingsSection
          title={roamToolSetText[set().set]}
          description={
            set().source === 'here' ? 'Set here.' : `${roamOriginText(set().from, props.places)}.`
          }
          action={
            <Show
              when={set().can.reset}
              fallback={
                <Show when={set().can.override}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={props.busy}
                    aria-label={`Change here: ${roamToolSetText[set().set]}`}
                    onClick={() =>
                      void props.change(() =>
                        props.roam.call('placeTools.override', {
                          place: props.place,
                          set: set().set,
                        })
                      )
                    }
                  >
                    Change here
                  </Button>
                </Show>
              }
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={props.busy}
                aria-label={`Use the ones above: ${roamToolSetText[set().set]}`}
                onClick={() => {
                  const { thing, set: name } = set()
                  props.ask({
                    title: `Go back to the ${roamToolSetText[name].toLowerCase()} from above?`,
                    lines: ['What you changed here is removed.'],
                    action: 'Go back',
                    run: () =>
                      props.roam.call('places.removeSetting', { place: props.place, thing }),
                  })
                }}
              >
                Use the ones above
              </Button>
            </Show>
          }
        >
          <For each={set().tools} keyed={(tool) => tool.name}>
            {(tool) => (
              <SettingsRow
                label={roamToolText(set().set, tool().name)}
                {...(tool().name === 'manage'
                  ? {
                      help: 'Agents can turn these tools on and off themselves. Once off, it stays off here.',
                    }
                  : {})}
              >
                <Switch
                  aria-label={`${roamToolSetText[set().set]}: ${roamToolText(set().set, tool().name)}`}
                  checked={tool().on}
                  disabled={
                    props.busy || !set().can.edit || (tool().name === 'manage' && !tool().on)
                  }
                  onChange={(on) =>
                    void props.change(() =>
                      props.roam.call('placeTools.switch', {
                        place: props.place,
                        set: set().set,
                        thing: set().thing,
                        tool: tool().name,
                        on,
                      })
                    )
                  }
                />
              </SettingsRow>
            )}
          </For>
        </SettingsSection>
      )}
    </For>
  )
}

function OtherSection(props: PageProps & { settings: RoamPlaceSettings }) {
  const place = () => props.settings.place.id
  const rows = () => otherRoamSettings(props.settings.settings)
  const detail = (row: ReturnType<typeof rows>[number]) =>
    row.state === 'unavailable'
      ? 'Unavailable'
      : row.locked
        ? 'Set by a file'
        : row.source === 'here'
          ? 'Set here'
          : roamOriginText(row.from, props.places)
  return (
    <Show when={rows().length > 0}>
      <SettingsSection
        title="Also in use"
        help="Turn off what this place and everything in it should not use."
      >
        <For each={rows()} keyed={(row) => row.thing}>
          {(row) => (
            <SettingsRow label={row().name} detail={detail(row())}>
              <Show
                when={row().can.remove}
                fallback={
                  <Switch
                    aria-label={row().name}
                    checked={row().state === 'applies'}
                    disabled={props.busy || !row().can.switch || row().state === 'unavailable'}
                    onChange={(on) =>
                      void props.change(() =>
                        props.roam.call('places.switchSetting', {
                          place: place(),
                          thing: row().thing,
                          on,
                        })
                      )
                    }
                  />
                }
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={props.busy}
                  aria-label={`Remove ${row().name}`}
                  onClick={() => {
                    const { name, thing } = row()
                    const at = place()
                    props.ask({
                      title: `Remove ${name}?`,
                      lines: ['This place and everything in it stop using it.'],
                      action: 'Remove',
                      destructive: true,
                      run: () => props.roam.call('places.removeSetting', { place: at, thing }),
                    })
                  }}
                >
                  Remove
                </Button>
              </Show>
            </SettingsRow>
          )}
        </For>
      </SettingsSection>
    </Show>
  )
}

function NewProjectSection(props: PageProps & { under: string }) {
  const [name, setName] = createSignal('')
  const [folder, setFolder] = createSignal('')
  const [closed, setClosed] = createSignal(false)
  const add = async () => {
    let made: string | undefined
    const added = await props.change(async () => {
      made = (
        await props.roam.call('places.makeProject', {
          under: props.under,
          name: name().trim(),
          folder: folder().trim(),
          private: closed(),
        })
      ).place
    })
    if (!added || made === undefined) return
    setName('')
    setFolder('')
    setClosed(false)
    chooseRoamPlace(made)
  }
  return (
    <SettingsSection title="New project here">
      <SettingsRow label="Project name">
        <Input
          aria-label="Project name"
          value={name()}
          maxlength={200}
          onInput={(event) => setName(event.currentTarget.value)}
        />
      </SettingsRow>
      <SettingsRow label="Project folder" help="A full path on this computer.">
        <Input
          aria-label="Project folder"
          value={folder()}
          maxlength={4096}
          onInput={(event) => setFolder(event.currentTarget.value)}
        />
      </SettingsRow>
      <SettingsRow label="Private" help="People from the places above can’t see it.">
        <Switch aria-label="Private" checked={closed()} onChange={setClosed} />
      </SettingsRow>
      <SettingsRow label="Add project">
        <Button
          type="button"
          size="sm"
          disabled={props.busy || name().trim() === '' || folder().trim() === ''}
          onClick={() => void add()}
        >
          Add project
        </Button>
      </SettingsRow>
    </SettingsSection>
  )
}

function MoveSection(props: PageProps & { settings: RoamPlaceSettings }) {
  const place = () => props.settings.place
  const targets = () => roamMoveTargets(place().id, props.places)
  const [archived, setArchived] = createSignal<Awaited<ReturnType<typeof readArchived>>>(undefined)
  let generation = 0
  function readArchived(under: string) {
    return props.roam.call('places.archived', { under }).catch(() => undefined)
  }
  const refresh = async (under: string) => {
    const mine = ++generation
    const next = await readArchived(under)
    if (mine === generation) setArchived(next)
  }
  onCleanup(() => {
    generation += 1
  })
  // Read again when a place appears or goes, which is what archiving and restoring do to the list.
  createEffect(
    () => [isRoamChat(place()) ? undefined : place().id, props.places.length] as const,
    ([under]) => {
      setArchived(undefined)
      if (under !== undefined) void refresh(under)
    }
  )
  const move = (to: string) => {
    const from = place()
    const target = props.places.find((each) => each.id === to)
    if (!target) return
    let preview: RoamMovePreview | undefined
    void props
      .change(async () => {
        preview = await props.roam.call('places.movePreview', { place: from.id, to })
      })
      .then((read) => {
        if (!read || !preview) return
        const lines = roamMoveConsequences(preview)
        props.ask({
          title: `Move ${from.name} to ${roamPlaceName(target)}?`,
          lines: lines.length > 0 ? lines : ['Its settings and people stay the same.'],
          action: 'Move',
          run: () => props.roam.call('places.move', { place: from.id, to }),
        })
      })
  }
  return (
    <Show
      when={
        props.settings.can.archive ||
        props.settings.can.move ||
        (archived()?.places.length ?? 0) > 0
      }
    >
      <SettingsSection title="Move and archive">
        <Show when={props.settings.can.move && targets().length > 0}>
          <SettingsRow label="Move to" help="You see what changes before it moves.">
            <NativeSelect
              aria-label="Move to"
              size="sm"
              value=""
              disabled={props.busy}
              options={[
                { value: '', label: 'Choose a place' },
                ...targets().map((each) => ({
                  value: each.id,
                  label: roamPlacePath(each, props.places),
                })),
              ]}
              onChange={(event) => {
                const to = event.currentTarget.value
                event.currentTarget.value = ''
                if (to !== '') move(to)
              }}
            />
          </SettingsRow>
        </Show>
        <Show when={props.settings.can.archive}>
          <SettingsRow label="Archive" help="Hides it for everyone. Its history is kept.">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={props.busy}
              onClick={() => {
                const { id, name } = place()
                props.ask({
                  title: `Archive ${name}?`,
                  lines: ['It is hidden for everyone. You can restore it from the place above.'],
                  action: 'Archive',
                  destructive: true,
                  run: () => props.roam.call('places.archive', { place: id }),
                })
              }}
            >
              Archive
            </Button>
          </SettingsRow>
        </Show>
        <For each={archived()?.places ?? []} keyed={(row) => row.id}>
          {(row) => (
            <SettingsRow label={row().name} detail="Archived">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={props.busy}
                aria-label={`Restore ${row().name}`}
                onClick={() => {
                  const under = place().id
                  const { id } = row()
                  void props
                    .change(() => props.roam.call('places.restore', { under, place: id }))
                    .then((restored) => {
                      if (restored) void refresh(under)
                    })
                }}
              >
                Restore
              </Button>
            </SettingsRow>
          )}
        </For>
        <Show when={archived()?.more}>
          <SettingsRow label="More archived" description="Only the newest are listed." />
        </Show>
      </SettingsSection>
    </Show>
  )
}
