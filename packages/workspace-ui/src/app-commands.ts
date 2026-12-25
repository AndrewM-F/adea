// The commands of the apps that are turned on: listed in the workspace search, and run by their
// `shortcut` while the app is open. Data ADEA shows; a downloaded app's command runs in its frame.
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { RegisteredApp } from '@adea-ai/app-sdk/registry'
import { commandContributions } from '@adea-ai/app-sdk/registry'
import { createSignal, type Accessor } from 'solid-js'

export type AppCommandResult = Readonly<{
  id: string
  kind: 'app-command'
  label: string
  /** The app it belongs to. */
  secondary: string
  messageId?: undefined
  workspaceId: string
  run: () => void
}>

const [enabledApps, setEnabledApps] = createSignal<Accessor<readonly RegisteredApp[]>>(
  () => () => [],
  // The workspace names its apps while it renders; without this a development build stops there.
  { ownedWrite: true }
)

/** Names the apps whose commands the search lists. */
export function provideAppCommands(apps: Accessor<readonly RegisteredApp[]>): void {
  setEnabledApps(() => apps)
}

type RunnableCommand = Readonly<{
  app: Pick<RegisteredApp, 'name'>
  title: string
  run: () => void | Promise<void>
}>

/** Runs an app's command; one that fails says so in a toast. */
export function runAppCommand(command: RunnableCommand): void {
  void Promise.resolve()
    .then(() => command.run())
    .catch(() => toast.error(`${command.app.name} couldn't run ${command.title}.`))
}

export const appCommands = (workspaceId: string): readonly AppCommandResult[] =>
  commandContributions(enabledApps()()).map((command) => ({
    id: command.key,
    kind: 'app-command' as const,
    label: command.title,
    secondary: command.app.name,
    workspaceId,
    run: () => runAppCommand(command),
  }))
