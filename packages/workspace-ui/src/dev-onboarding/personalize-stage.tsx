/*
 * Make ADEA yours (adea#335): one skippable screen over the preferences ADEA already has. Each
 * choice is written to its own store as it is picked (the appearance document, the Dev view's
 * session layout, Appearance › Terminal's view, Appearance › Agent view), so the app behind the
 * setup changes with it and the preview beside each row shows the same choice in small. Nothing
 * here is a second copy of a setting.
 */
import {
  sessionSurfacePreferences,
  setDefaultSessionSurface,
  type SessionSurface,
} from '@adea-ai/dev-view/session-surface'
import {
  devSessionLayout,
  setDevSessionLayout,
  setTerminalView,
  toolbarPreferences,
  updateToolbarPreferences,
  type DevSessionLayout,
  type TerminalView,
} from '@adea-ai/dev-view/terminal-preferences'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { StageActions } from './stage-actions'

export type AppearanceMode = 'system' | 'light' | 'dark'

/** The appearance document's mode, as the host's theme provider reads and writes it. */
export type AppearanceModePort = Readonly<{
  mode: () => AppearanceMode
  setMode: (mode: AppearanceMode) => void
}>

const THEME_OPTIONS = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const satisfies ReadonlyArray<{ value: AppearanceMode; label: string }>

const LAYOUT_OPTIONS = [
  { value: 'horizontal', label: 'Horizontal' },
  { value: 'vertical', label: 'Vertical' },
] as const satisfies ReadonlyArray<{ value: DevSessionLayout; label: string }>

const TERMINAL_OPTIONS = [
  { value: 'adea', label: 'ADEA' },
  { value: 'shell', label: 'Shell (PS1)' },
] as const satisfies ReadonlyArray<{ value: TerminalView; label: string }>

const AGENT_OPTIONS = [
  { value: 'terminal', label: 'Agent TUI' },
  { value: 'chat', label: 'Chat UI' },
] as const satisfies ReadonlyArray<{ value: SessionSurface; label: string }>

/** A small frame a preview draws in, on the theme's own surfaces. */
function PreviewFrame(props: { label: string; children: JSX.Element }): JSX.Element {
  return (
    <div
      role="img"
      aria-label={props.label}
      data-personalize-preview=""
      class="flex min-h-20 w-36 shrink-0 overflow-hidden rounded-md border border-border bg-background text-foreground"
    >
      {props.children}
    </div>
  )
}

const bar = 'rounded-sm bg-muted'

function LayoutPreview(props: { layout: DevSessionLayout }): JSX.Element {
  return (
    <PreviewFrame
      label={props.layout === 'horizontal' ? 'Sessions as tabs' : 'Sessions under projects'}
    >
      <div
        class="flex w-8 flex-col gap-1 border-e border-border p-1"
        data-preview-layout={props.layout}
      >
        <span class={cn(bar, 'h-1.5')} />
        <Show when={props.layout === 'vertical'}>
          <span class={cn(bar, 'ms-1 h-1')} />
          <span class={cn(bar, 'ms-1 h-1')} />
        </Show>
        <span class={cn(bar, 'h-1.5')} />
      </div>
      <div class="flex flex-1 flex-col gap-1 p-1">
        <Show when={props.layout === 'horizontal'}>
          <div class="flex gap-0.5">
            <span class="h-1.5 w-4 rounded-sm bg-primary" />
            <span class={cn(bar, 'h-1.5 w-4')} />
          </div>
        </Show>
        <span class="flex-1 rounded-sm border border-border" />
      </div>
    </PreviewFrame>
  )
}

function TerminalPreview(props: { view: TerminalView }): JSX.Element {
  return (
    <PreviewFrame label={props.view === 'adea' ? 'ADEA terminal' : 'Shell prompt'}>
      <div class="flex min-w-0 flex-1 flex-col gap-1 p-1.5 font-mono text-2xs leading-tight">
        <Show
          when={props.view === 'adea'}
          fallback={
            <>
              <span class="truncate">~ $ git status</span>
              <span class="truncate text-muted-foreground">nothing to commit</span>
              <span>~ $</span>
            </>
          }
        >
          <span class="truncate rounded-sm border border-border px-1">git status</span>
          <span class="truncate text-muted-foreground">nothing to commit</span>
          <span class="mt-auto truncate rounded-sm bg-muted px-1">Run a command</span>
        </Show>
      </div>
    </PreviewFrame>
  )
}

function AgentPreview(props: { surface: SessionSurface }): JSX.Element {
  return (
    <PreviewFrame label={props.surface === 'chat' ? 'Agent as chat' : 'Agent in its terminal'}>
      <div class="flex min-w-0 flex-1 flex-col gap-1 p-1.5 text-2xs leading-tight">
        <Show
          when={props.surface === 'chat'}
          fallback={
            <div class="flex flex-1 flex-col gap-0.5 rounded-sm border border-border p-1 font-mono">
              <span class="truncate">{'> fix the tests'}</span>
              <span class="truncate text-muted-foreground">Editing 2 files</span>
            </div>
          }
        >
          <span class="max-w-full self-end truncate rounded-md bg-primary px-1.5 text-primary-foreground">
            Fix the tests
          </span>
          <span class="max-w-full self-start truncate rounded-md bg-muted px-1.5">
            Editing 2 files
          </span>
        </Show>
      </div>
    </PreviewFrame>
  )
}

function ThemePreview(): JSX.Element {
  return (
    <PreviewFrame label="Theme">
      <div class="flex flex-1 flex-col gap-1 p-1.5">
        <span class="text-xs font-semibold">Aa</span>
        <span class="h-1.5 w-10 rounded-sm bg-primary" />
        <span class={cn(bar, 'h-1.5 w-14')} />
      </div>
    </PreviewFrame>
  )
}

function Row(props: { title: string; control: JSX.Element; preview: JSX.Element }): JSX.Element {
  return (
    <div
      class="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-border p-3"
      data-personalize-row
    >
      {/* The preview goes under the control when the setup is too narrow for both. */}
      <div class="flex min-w-0 flex-1 basis-56 flex-col gap-2">
        <Text as="span" variant="label">
          {props.title}
        </Text>
        {props.control}
      </div>
      {props.preview}
    </div>
  )
}

export function PersonalizeStage(props: {
  theme?: AppearanceModePort | undefined
  onDone: () => void
  onSkip: () => void
  onBack: () => void
}): JSX.Element {
  return (
    <div class="flex flex-col gap-3" data-onboarding-personalize>
      <Show when={props.theme}>
        {(theme) => (
          <Row
            title="Theme"
            control={
              <ChoiceGroup
                aria-label="Theme"
                value={theme().mode()}
                options={THEME_OPTIONS}
                onChange={(mode) => theme().setMode(mode)}
              />
            }
            preview={<ThemePreview />}
          />
        )}
      </Show>
      <Row
        title="Tabs"
        control={
          <ChoiceGroup
            aria-label="Tabs"
            value={devSessionLayout()}
            options={LAYOUT_OPTIONS}
            onChange={setDevSessionLayout}
          />
        }
        preview={<LayoutPreview layout={devSessionLayout()} />}
      />
      <Row
        title="Terminal"
        control={
          <ChoiceGroup
            aria-label="Terminal view"
            value={toolbarPreferences().view}
            options={TERMINAL_OPTIONS}
            onChange={(view) => updateToolbarPreferences((saved) => setTerminalView(saved, view))}
          />
        }
        preview={<TerminalPreview view={toolbarPreferences().view} />}
      />
      <Row
        title="Agents"
        control={
          <ChoiceGroup
            aria-label="Agent view"
            value={sessionSurfacePreferences().defaultSurface}
            options={AGENT_OPTIONS}
            onChange={setDefaultSessionSurface}
          />
        }
        preview={<AgentPreview surface={sessionSurfacePreferences().defaultSurface} />}
      />
      <StageActions
        onBack={props.onBack}
        onSkip={props.onSkip}
        primary="Continue"
        onPrimary={props.onDone}
      />
    </div>
  )
}
