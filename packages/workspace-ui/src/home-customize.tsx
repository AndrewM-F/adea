import { cn } from '@adea-ai/app-ui/lib/utils'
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
import { ImageUp, RefreshCw, Trash2 } from 'lucide-solid'
import { createSignal, For, Match, onCleanup, Show, Switch as Branch } from 'solid-js'
import { homeCatalogFor, type HomeTheme } from './home-catalog'
import {
  defaultHomeSettings,
  HOME_COLORS,
  HOME_WIDGETS,
  type HomeBackgroundMode,
  type HomeClock,
  type HomeColorId,
  type HomeRotation,
  type HomeSettingsV1,
} from './home-settings'
import { clearHomeUpload, writeHomeUpload } from './home-upload-store'
import {
  convertHomeUpload,
  createHomeUploadRunner,
  HOME_UPLOAD_ACCEPT,
  homeUploadKind,
  type HomeUploadState,
} from './home-webp'

const ROTATE = 'rotate'

/**
 * The catalog row: one card per scene drawn for the current theme, then Rotate
 * (cycle through them) and a "More soon" placeholder, all the size of a thumbnail.
 */
function CatalogRow(props: {
  theme: HomeTheme
  rotating: boolean
  catalogId: string
  onPick: (id: string) => void
}) {
  return (
    <div class="flex flex-wrap items-start gap-2">
      <ToggleGroup
        variant="outline"
        aria-label="Catalog"
        value={props.rotating ? ROTATE : props.catalogId}
        onChange={(value: string | null) => value && props.onPick(value)}
      >
        <For each={homeCatalogFor(props.theme)}>
          {(entry) => (
            <ToggleGroupItem value={entry.id} aria-label={entry.name} title={entry.name}>
              <img alt="" src={entry.src} class="aspect-video w-20 rounded-sm object-cover" />
            </ToggleGroupItem>
          )}
        </For>
        <ToggleGroupItem value={ROTATE} aria-label="Rotate" title="Rotate">
          <span class="flex aspect-video w-20 flex-col items-center justify-center gap-0.5 rounded-sm bg-muted text-xs text-muted-foreground">
            <RefreshCw class="size-4" aria-hidden="true" />
            Rotate
          </span>
        </ToggleGroupItem>
      </ToggleGroup>
      <span class="flex aspect-video w-20 items-center justify-center rounded-sm border border-dashed border-border text-xs text-muted-foreground">
        More soon
      </span>
    </div>
  )
}

/** Customize Home: background, widgets and header, applied as they change. */
export function HomeCustomizeSheet(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  settings: HomeSettingsV1
  /** The app theme, which decides the scenes the catalog offers. */
  theme: HomeTheme
  onChange: (settings: HomeSettingsV1) => void
  hasUpload: boolean
  onUploaded: () => void
}) {
  const set = (patch: Partial<HomeSettingsV1>) => props.onChange({ ...props.settings, ...patch })
  const [upload, setUpload] = createSignal<HomeUploadState>({ kind: 'idle' })
  const [dragging, setDragging] = createSignal(false)
  const [input, setInput] = createSignal<HTMLInputElement>()

  const runner = createHomeUploadRunner({
    convert: (file, onProgress, signal) => convertHomeUpload(file, onProgress, signal),
    commit: async (blob) => {
      await writeHomeUpload(blob)
      set({ background: 'upload' })
      props.onUploaded()
    },
    onState: setUpload,
  })
  onCleanup(() => runner.cancel())

  const convert = (file: File | undefined) => {
    if (!file) return
    if (!homeUploadKind(file)) {
      setUpload({ kind: 'failed', message: 'Use an image, GIF or video.' })
      return
    }
    void runner.start(file)
  }

  /** Rotation lives inside the Catalog tab; the stored mode stays 'rotate'. */
  const tab = () => (props.settings.background === 'rotate' ? 'catalog' : props.settings.background)

  const progress = () => {
    const state = upload()
    return state.kind === 'converting' ? Math.round(state.progress * 100) : 0
  }
  const failure = () => {
    const state = upload()
    return state.kind === 'failed' ? state.message : undefined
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
                onChange={(value: string | null) =>
                  value && value !== tab() && set({ background: value as HomeBackgroundMode })
                }
              >
                <ToggleGroupItem value="catalog">Catalog</ToggleGroupItem>
                <ToggleGroupItem value="color">Color</ToggleGroupItem>
                <ToggleGroupItem value="upload">Upload</ToggleGroupItem>
              </ToggleGroup>

              <Branch>
                <Match when={tab() === 'catalog'}>
                  <CatalogRow
                    rotating={props.settings.background === 'rotate'}
                    theme={props.theme}
                    catalogId={props.settings.catalog[props.theme]}
                    onPick={(id) =>
                      set(
                        id === ROTATE
                          ? { background: 'rotate' }
                          : {
                              background: 'catalog',
                              catalog: { ...props.settings.catalog, [props.theme]: id },
                            }
                      )
                    }
                  />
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
                </Match>
                <Match when={props.settings.background === 'color'}>
                  <ToggleGroup
                    variant="outline"
                    aria-label="Color"
                    value={props.settings.color}
                    onChange={(value: string | null) =>
                      value && set({ color: value as HomeColorId })
                    }
                  >
                    <For each={HOME_COLORS}>
                      {(color) => (
                        <ToggleGroupItem
                          value={color.id}
                          aria-label={color.label}
                          title={color.label}
                        >
                          <span
                            aria-hidden="true"
                            class={cn('size-5 rounded-full border border-border', color.swatch)}
                          />
                        </ToggleGroupItem>
                      )}
                    </For>
                  </ToggleGroup>
                </Match>
                <Match when={props.settings.background === 'upload'}>
                  <Input
                    ref={setInput}
                    type="file"
                    class="sr-only"
                    tabIndex={-1}
                    aria-label="Background file"
                    accept={HOME_UPLOAD_ACCEPT}
                    onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                      const file = event.currentTarget.files?.[0]
                      event.currentTarget.value = ''
                      convert(file)
                    }}
                  />
                  <div
                    class={cn(
                      'flex h-24 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border text-muted-foreground',
                      { 'border-primary bg-muted': dragging() }
                    )}
                    onDragOver={(event) => {
                      event.preventDefault()
                      setDragging(true)
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(event) => {
                      event.preventDefault()
                      setDragging(false)
                      convert(event.dataTransfer?.files[0])
                    }}
                  >
                    <ImageUp class="size-5" aria-hidden="true" />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={upload().kind === 'converting'}
                      onClick={() => input()?.click()}
                    >
                      {props.hasUpload ? 'Replace' : 'Choose file'}
                    </Button>
                  </div>
                  <Branch>
                    <Match when={upload().kind === 'converting'}>
                      <div class="flex items-center gap-2" role="status">
                        <Progress class="flex-1" aria-label="Converting" value={progress()} />
                        <Button size="xs" variant="ghost" onClick={() => runner.cancel()}>
                          Cancel
                        </Button>
                      </div>
                    </Match>
                    <Match when={failure()}>
                      {(message) => (
                        <p class="text-sm text-destructive" role="alert">
                          {message()}
                        </p>
                      )}
                    </Match>
                    <Match when={props.hasUpload}>
                      <div>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={async () => {
                            await clearHomeUpload()
                            props.onUploaded()
                          }}
                        >
                          <Trash2 aria-hidden="true" />
                          Remove
                        </Button>
                      </div>
                    </Match>
                  </Branch>
                </Match>
              </Branch>
            </SettingsSection>

            <Show when={props.settings.background !== 'color'}>
              <SettingsSection title="Look">
                <SettingsRow label="Dim">
                  <Slider
                    class="w-40"
                    aria-label="Dim"
                    minValue={0}
                    maxValue={80}
                    step={5}
                    valueLabel
                    value={[props.settings.dim]}
                    onChange={(value: number[]) => set({ dim: value[0] ?? props.settings.dim })}
                    getValueLabel={(params: { values: number[] }) => `${params.values[0]}%`}
                  />
                </SettingsRow>
              </SettingsSection>
            </Show>

            <SettingsSection title="Widgets">
              <For
                each={props.settings.layout
                  .flat()
                  .map((id) => HOME_WIDGETS.find((widget) => widget.id === id)!)}
              >
                {(widget) => (
                  <SettingsRow label={widget.label}>
                    <Switch
                      aria-label={widget.label}
                      checked={props.settings.widgets[widget.id]}
                      onChange={(checked: boolean) =>
                        set({ widgets: { ...props.settings.widgets, [widget.id]: checked } })
                      }
                    />
                  </SettingsRow>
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
          <Button variant="ghost" onClick={() => props.onChange(defaultHomeSettings)}>
            Reset
          </Button>
          <Button onClick={() => props.onOpenChange(false)}>Done</Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
