import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { AccentPicker } from '@adea-ai/ui/components/composites/accent-picker'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { Slider } from '@adea-ai/ui/components/ui/slider'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { ImageUp, RefreshCw, Trash2 } from '@lucide/solid'
import { createEffect, createSignal, For, Match, onSettled, Show, Switch as Branch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { homeCatalogFor, type HomeTheme } from './home-catalog'
import {
  defaultHomeSettings,
  HOME_COLORS,
  homeLayoutFor,
  homeWidgetShown,
  type HomeClock,
  type HomeColorId,
  type HomeRotation,
  type HomeSettingsV1,
} from './home-settings'
import { clearHomeUpload, writeHomeUpload } from './home-upload-store'
import type { HomeWidgetEntry } from './home-widget-kit'
import {
  convertHomeUpload,
  createHomeUploadRunner,
  HOME_UPLOAD_ACCEPT,
  homeUploadKind,
  type HomeUploadState,
} from './home-webp'

const ROTATE = 'rotate'

/** The theme grounds as swatches painted from the theme's own variables, light and dark alike. */
const HOME_COLOR_OPTIONS = HOME_COLORS.map((color) => ({
  id: color.id,
  label: color.label,
  light: `var(${color.token})`,
  dark: `var(${color.token})`,
}))

const UPLOAD = 'upload'

/**
 * The Image row: one card per scene drawn for the current theme, Rotate (cycle through them),
 * the uploaded image once there is one, and Upload, all the size of a thumbnail. Upload opens
 * the file picker and takes a dropped file.
 */
function ImageRow(props: {
  theme: HomeTheme
  rotating: boolean
  uploaded: boolean
  /** The scene Home shows, when it shows one. */
  catalogId?: string
  uploadUrl?: string
  busy: boolean
  uploadRef: (element: HTMLButtonElement) => void
  onPick: (id: string) => void
  onUpload: () => void
  onDrop: (file: File | undefined) => void
}) {
  const [dragging, setDragging] = createSignal(false)
  return (
    // Every tile is one 16:9 box sharing the row's width, and hover, focus and the pick are a
    // ring on that box (`[data-home-picker]` in conventional-workspace.css), never a fill behind it.
    <div data-home-picker>
      <ToggleGroup
        variant="outline"
        aria-label="Image"
        value={props.rotating ? ROTATE : props.uploaded ? UPLOAD : (props.catalogId ?? null)}
        onChange={(value: string | null) => value && props.onPick(value)}
      >
        <For each={homeCatalogFor(props.theme)}>
          {(entry) => (
            <ToggleGroupItem
              value={entry.id}
              aria-label={entry.name}
              title={entry.name}
              data-home-tile
            >
              <img alt="" src={entry.still} class="size-full object-cover" />
            </ToggleGroupItem>
          )}
        </For>
        <ToggleGroupItem value={ROTATE} aria-label="Rotate" title="Rotate" data-home-tile>
          <span class="flex size-full flex-col items-center justify-center gap-0.5 bg-muted text-xs text-muted-foreground">
            <RefreshCw class="size-4" aria-hidden="true" />
            Rotate
          </span>
        </ToggleGroupItem>
        <Show when={props.uploadUrl}>
          {(url) => (
            <ToggleGroupItem
              value={UPLOAD}
              aria-label="Your image"
              title="Your image"
              data-home-tile
            >
              <img alt="" src={url()} class="size-full object-cover" />
            </ToggleGroupItem>
          )}
        </Show>
      </ToggleGroup>
      <Button
        ref={props.uploadRef}
        variant="outline"
        aria-label={props.uploadUrl ? 'Replace your image' : 'Upload an image'}
        title={props.uploadUrl ? 'Replace your image' : 'Upload an image'}
        // Not `disabled`: the button that started the conversion keeps keyboard focus.
        aria-disabled={props.busy ? 'true' : undefined}
        data-dragging={dragging() ? '' : undefined}
        data-home-tile
        onClick={() => {
          if (!props.busy) props.onUpload()
        }}
        onDragOver={(event: DragEvent) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event: DragEvent) => {
          event.preventDefault()
          setDragging(false)
          if (!props.busy) props.onDrop(event.dataTransfer?.files[0])
        }}
      >
        <span
          class={cn(
            'flex size-full flex-col items-center justify-center gap-0.5 bg-muted text-xs text-muted-foreground',
            {
              'text-primary': dragging(),
            }
          )}
        >
          <ImageUp class="size-4" aria-hidden="true" />
          Upload
        </span>
      </Button>
    </div>
  )
}

/** The fields a background pick writes. */
const BACKGROUND_KEYS = ['background', 'catalog', 'color', 'rotation'] as const

/** Customize Home: background, widgets and header, applied as they change. */
export function HomeCustomizeSheet(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  settings: HomeSettingsV1
  /** The widgets Home offers, each with its card's title and icon. */
  widgets: readonly HomeWidgetEntry[]
  /** The app theme, which decides the scenes the catalog offers. */
  theme: HomeTheme
  onChange: (settings: HomeSettingsV1) => void
  hasUpload: boolean
  /** The uploaded image's object URL, for its card in the Image row. */
  uploadUrl?: string
  onUploaded: () => void
}) {
  // A background patch is the person's pick, so it outlives later changes to the default.
  const set = (patch: Partial<HomeSettingsV1>) =>
    props.onChange({
      ...props.settings,
      ...patch,
      ...(BACKGROUND_KEYS.some((key) => key in patch) ? { backgroundChosen: true } : {}),
    })
  const [upload, setUpload] = createSignal<HomeUploadState>({ kind: 'idle' })
  const [input, setInput] = createSignal<HTMLInputElement>()
  /** Takes focus when the control that had it (Cancel, Remove) goes away. */
  let uploadButton: HTMLButtonElement | undefined
  let cancelButton: HTMLButtonElement | undefined

  const runner = createHomeUploadRunner({
    convert: (file, onProgress, signal) => convertHomeUpload(file, onProgress, signal),
    commit: async (blob, signal) => {
      await writeHomeUpload(blob, signal)
      if (signal.aborted) return
      set({ background: 'upload' })
      props.onUploaded()
    },
    onState: (state) => {
      // Cancel leaves when the conversion ends by itself too.
      if (state.kind !== 'converting' && cancelButton && document.activeElement === cancelButton)
        uploadButton?.focus()
      setUpload(state)
    },
  })
  onSettled(() => () => runner.cancel())

  const convert = (file: File | undefined) => {
    if (!file) return
    if (!homeUploadKind(file)) {
      setUpload({ kind: 'failed', message: 'Use an image, GIF or video.' })
      return
    }
    void runner.start(file)
  }
  // A refused or failed file is a toast: the sheet keeps its layout.
  createEffect(upload, (state) => {
    if (state.kind === 'failed') notifyError(state.message, { key: 'home-background-upload' })
  })

  /** Scenes, Rotate and the upload all live in the Image tab; the stored mode says which. */
  const tab = () => (props.settings.background === 'color' ? 'color' : 'image')

  const progress = () => {
    const state = upload()
    return state.kind === 'converting' ? Math.round(state.progress * 100) : 0
  }

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent side="end" closeLabel="Close Customize Home">
        <SheetHeader>
          <SheetTitle>Customize Home</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <div class="flex flex-col gap-4">
            <SettingsSection title="Background" bodyLayout="content">
              <ToggleGroup
                attached
                size="sm"
                variant="outline"
                aria-label="Background"
                value={tab()}
                onChange={(value: string | null) => {
                  if (!value || value === tab()) return
                  const { background, imageMode } = props.settings
                  if (value === 'color')
                    set({
                      background: 'color',
                      ...(background === 'color' ? {} : { imageMode: background }),
                    })
                  else
                    set({
                      background:
                        imageMode === 'upload' && !props.hasUpload ? 'catalog' : imageMode,
                    })
                }}
              >
                <ToggleGroupItem value="image">Image</ToggleGroupItem>
                <ToggleGroupItem value="color">Color</ToggleGroupItem>
              </ToggleGroup>
              <Input
                ref={setInput}
                type="file"
                // `w-px` beats the Input's own `w-full`, so the hidden picker cannot widen the sheet.
                class="sr-only w-px"
                tabindex={-1}
                aria-label="Background file"
                accept={HOME_UPLOAD_ACCEPT}
                onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  convert(file)
                }}
              />

              <Branch>
                <Match when={tab() === 'image'}>
                  <ImageRow
                    rotating={props.settings.background === 'rotate'}
                    uploaded={props.settings.background === 'upload' && props.hasUpload}
                    theme={props.theme}
                    catalogId={
                      props.settings.background === 'catalog'
                        ? props.settings.catalog[props.theme]
                        : undefined
                    }
                    uploadUrl={props.hasUpload ? props.uploadUrl : undefined}
                    busy={upload().kind === 'converting'}
                    uploadRef={(element) => (uploadButton = element)}
                    onUpload={() => input()?.click()}
                    onDrop={convert}
                    onPick={(id) =>
                      set(
                        id === ROTATE
                          ? { background: 'rotate' }
                          : id === UPLOAD
                            ? { background: 'upload' }
                            : {
                                background: 'catalog',
                                catalog: { ...props.settings.catalog, [props.theme]: id },
                              }
                      )
                    }
                  />
                  <Show when={upload().kind === 'converting'}>
                    <div class="flex items-center gap-2" role="status">
                      <Progress class="flex-1" aria-label="Converting" value={progress()} />
                      <Button
                        ref={(element: HTMLButtonElement) => (cancelButton = element)}
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          runner.cancel()
                          uploadButton?.focus()
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </Show>
                  <Show when={props.settings.background === 'rotate'}>
                    <SettingsRow label="Change">
                      <ToggleGroup
                        attached
                        size="sm"
                        variant="outline"
                        aria-label="Change"
                        value={props.settings.rotation}
                        onChange={(value: string | null) =>
                          value && set({ rotation: value as HomeRotation })
                        }
                      >
                        <ToggleGroupItem value="hourly">Hourly</ToggleGroupItem>
                        <ToggleGroupItem value="daily">Daily</ToggleGroupItem>
                        <ToggleGroupItem value="launch">On launch</ToggleGroupItem>
                      </ToggleGroup>
                    </SettingsRow>
                  </Show>
                  <Show when={props.settings.background === 'upload' && props.hasUpload}>
                    <div>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={async () => {
                          try {
                            await clearHomeUpload()
                          } catch {
                            notifyError('Couldn’t remove your image. Try again.', {
                              key: 'home-background-upload',
                            })
                            return
                          }
                          set({ background: 'catalog' })
                          props.onUploaded()
                          uploadButton?.focus()
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                        Remove
                      </Button>
                    </div>
                  </Show>
                </Match>
                <Match when={props.settings.background === 'color'}>
                  {/* The Appearance panel's accent control: the theme grounds as swatches, then
                      Custom, which opens the same color picker anchored under it. */}
                  <AccentPicker
                    label="Color"
                    inherit={false}
                    options={HOME_COLOR_OPTIONS}
                    value={props.settings.color}
                    onValueChange={(value) =>
                      set({ color: (value ?? defaultHomeSettings.color) as HomeColorId })
                    }
                  />
                </Match>
              </Branch>
            </SettingsSection>

            <Show when={props.settings.background !== 'color'}>
              <SettingsSection title="Look">
                <SettingsRow label="Dim">
                  {/* The slider fills its parent's width, so a sized wrapper gives the track its
                      length; the value reads beside it rather than floating over the thumb. */}
                  <span class="flex w-56 max-w-full min-w-0 items-center gap-3">
                    <Slider
                      class="flex-1"
                      aria-label="Dim"
                      minValue={0}
                      maxValue={80}
                      step={5}
                      value={[props.settings.dim]}
                      onChange={(value: number[]) => set({ dim: value[0] ?? props.settings.dim })}
                    />
                    <span class="min-w-9 shrink-0 text-end whitespace-nowrap text-sm text-muted-foreground tabular-nums">
                      {props.settings.dim}%
                    </span>
                  </span>
                </SettingsRow>
              </SettingsSection>
            </Show>

            <SettingsSection title="Widgets">
              <For
                each={homeLayoutFor(props.settings.layout, props.widgets)
                  .flat()
                  .flatMap((id) => props.widgets.filter((widget) => widget.id === id))}
              >
                {(widget) => (
                  // SettingsRow's label is text only, so this row draws the widget's icon beside
                  // it on the same edges and dividers.
                  <div
                    data-slot="settings-row"
                    data-home-widget-row={widget.id}
                    class="flex items-center justify-between gap-4 p-4"
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <span class="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary [&_svg]:size-3.5">
                        <Dynamic component={widget.icon} aria-hidden="true" />
                      </span>
                      <span class="truncate text-sm font-medium">{widget.title}</span>
                    </span>
                    <Switch
                      aria-label={widget.title}
                      checked={homeWidgetShown(props.settings, widget)}
                      onChange={(checked: boolean) =>
                        set({ widgets: { ...props.settings.widgets, [widget.id]: checked } })
                      }
                    />
                  </div>
                )}
              </For>
            </SettingsSection>

            <SettingsSection title="Header">
              <SettingsRow label="Clock">
                <ToggleGroup
                  attached
                  size="sm"
                  variant="outline"
                  aria-label="Clock"
                  value={props.settings.clock}
                  onChange={(value: string | null) => value && set({ clock: value as HomeClock })}
                >
                  <ToggleGroupItem value="12h">12 h</ToggleGroupItem>
                  <ToggleGroupItem value="24h">24 h</ToggleGroupItem>
                  <ToggleGroupItem value="off">Off</ToggleGroupItem>
                </ToggleGroup>
              </SettingsRow>
              <SettingsRow label="Greeting">
                <Switch
                  aria-label="Greeting"
                  checked={props.settings.greeting}
                  onChange={(checked: boolean) => set({ greeting: checked })}
                />
              </SettingsRow>
              <SettingsRow label="Today’s focus">
                <Switch
                  aria-label="Today’s focus"
                  checked={props.settings.focus}
                  onChange={(checked: boolean) => set({ focus: checked })}
                />
              </SettingsRow>
              <SettingsRow label="Open ADEA on Home">
                <Switch
                  aria-label="Open ADEA on Home"
                  checked={props.settings.openOnLaunch}
                  onChange={(checked: boolean) => set({ openOnLaunch: checked })}
                />
              </SettingsRow>
            </SettingsSection>
          </div>
        </SheetBody>
        <SheetFooter>
          <Button
            variant="ghost"
            onClick={() => {
              // A file still converting would become the background after the reset.
              runner.cancel()
              props.onChange(defaultHomeSettings)
            }}
          >
            Reset
          </Button>
          <Button onClick={() => props.onOpenChange(false)}>Done</Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
