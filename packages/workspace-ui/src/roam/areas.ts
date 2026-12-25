// Where each area of Roam adds its views. An area adds one entry to the list it needs and nothing
// else: the button, the frame, the title and the close control are drawn for it. Load components
// lazily, so that a closed view costs nothing, and keep each list in the order of the titles.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RoamCommandOps } from '@adea-ai/types/roam/commands'
import type { RoamConversationOps } from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamDiagnosticsOps } from '@adea-ai/types/roam/diagnostics'
import type { RoamDocumentOps } from '@adea-ai/types/roam/documents'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamMachineOps } from '@adea-ai/types/roam/machines'
import type { RoamMentionsOps } from '@adea-ai/types/roam/mentions'
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import type { RoamPromptOps } from '@adea-ai/types/roam/prompts'
import type { RoamReviewOps } from '@adea-ai/types/roam/reviews'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import type { RoamTerminalOps } from '@adea-ai/types/roam/terminals'
import {
  Activity,
  FileDiff,
  FileText,
  Folder,
  type LucideIcon,
  MessagesSquare,
  PanelsTopLeft,
  PenTool,
  ScrollText,
  SquareTerminal,
} from '@lucide/solid'
import { type Component } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import type { RoamSharedSideOps } from './shared-side-view'
import { ROAM_VIEWS_ID } from './views/session-views-id'

/** The operations the session view itself uses. An area's own come with its entry below. */
export type RoamAgentOps = RoamCommandOps &
  RoamConversationOps &
  RoamFilesOps &
  RoamMentionsOps &
  RoamPlaceOps &
  RoamSessionOps &
  RoamSpendOps

export type RoamViewProps<Ops> = Readonly<{
  roam: RoamConnection<Ops>
  /** The session, which is also the place its files, documents and terminals belong to. */
  session: string
  /** The conversation shown: the session's own, or one of its subagents. */
  conversation: string
  /** How many of its runs ended while it was shown: files may have changed, so read them again. */
  runs?: number
}>

type RoamEntryOf<Ops> = Readonly<{
  id: string
  title: string
  component: Component<RoamViewProps<Ops>>
}>

/** A view that opens beside the conversation, from a button in its header. */
export type RoamSideView = RoamEntryOf<RoamAgentOps> &
  Readonly<{
    icon: LucideIcon
    /** Draws to its own edges, and can take the conversation's place for more room. */
    fills?: boolean
  }>

/** An entry of an area that knows only its own operations. */
export const roamSideView = <Ops>(
  view: RoamEntryOf<Ops> & Pick<RoamSideView, 'icon' | 'fills'>
): RoamSideView => view as unknown as RoamSideView

export const ROAM_SIDE_VIEWS: readonly RoamSideView[] = [
  roamSideView<RoamSharedSideOps>({
    id: 'shared',
    title: 'Boards, widgets and previews',
    icon: PenTool,
    fills: true,
    component: lazy(async () => ({
      default: (await import('./shared-side-view')).RoamSharedSideView,
    })),
  }),
  roamSideView<RoamDocumentOps>({
    id: 'documents',
    title: 'Documents',
    icon: FileText,
    component: lazy(async () => ({
      default: (await import('./documents-side-view')).RoamDocumentsSideView,
    })),
  }),
  roamSideView<RoamFilesOps & RoamSessionOps>({
    id: 'files',
    title: 'Files',
    icon: Folder,
    component: lazy(async () => ({ default: (await import('./session-files')).RoamSessionFiles })),
  }),
  roamSideView({
    id: 'agent-messages',
    title: 'Messages from other agents',
    icon: MessagesSquare,
    component: lazy(async () => ({
      default: (await import('./agent-messages-view')).RoamAgentMessagesView,
    })),
  }),
  roamSideView<RoamPromptOps>({
    id: 'prompt',
    title: 'Prompt',
    icon: ScrollText,
    component: lazy(async () => ({
      default: (await import('./effective-prompt-panel')).RoamEffectivePromptPanel,
    })),
  }),
  roamSideView<RoamReviewOps>({
    id: 'review',
    title: 'Review',
    icon: FileDiff,
    fills: true,
    component: lazy(async () => ({ default: (await import('./reviews')).RoamReviews })),
  }),
  roamSideView<RoamDiagnosticsOps>({
    id: 'run-details',
    title: 'Run details',
    icon: Activity,
    component: lazy(async () => ({
      default: (await import('./diagnostics-panel')).RoamRunDetails,
    })),
  }),
  roamSideView<RoamTerminalOps>({
    id: 'terminals',
    title: 'Terminals',
    icon: SquareTerminal,
    fills: true,
    component: lazy(async () => ({ default: (await import('./terminals')).RoamTerminals })),
  }),
  roamSideView({
    id: ROAM_VIEWS_ID,
    title: 'Views',
    icon: PanelsTopLeft,
    fills: true,
    component: lazy(async () => ({
      default: (await import('./views/session-views')).RoamSessionViews,
    })),
  }),
]

/** A control in the bar under the message field, after the model. */
export type RoamComposerItem = RoamEntryOf<RoamAgentOps>

export const roamComposerItem = <Ops>(item: RoamEntryOf<Ops>): RoamComposerItem =>
  item as unknown as RoamComposerItem

export const ROAM_COMPOSER_ITEMS: readonly RoamComposerItem[] = [
  roamComposerItem<RoamMachineOps & RoamFilesOps & RoamSessionOps>({
    id: 'machine',
    title: 'Machine',
    component: lazy(async () => ({ default: (await import('./location-pill')).RoamLocationPill })),
  }),
]

/** What a section opened: the id is its own, `message` a place in it. */
export type RoamListItem = Readonly<{ id: string; message?: string }>
type InWorkspace = Readonly<{
  client: AgentHqApiClient
  workspaceId: string
  /** Whether Agent view's own list has this conversation. */
  listed?: (id: string) => boolean
}>

/** A list below the Roam sessions in the sidebar, and what shows in place of a session. */
export type RoamListSection = Readonly<{
  id: string
  title: string
  /** Left out, the section is always there. */
  shown?: (at: InWorkspace) => boolean
  list: Component<
    InWorkspace & Readonly<{ selected: string | undefined; onOpen: (item: RoamListItem) => void }>
  >
  page: Component<InWorkspace & Readonly<{ item: RoamListItem; onBack: () => void }>>
}>

export const ROAM_LIST_SECTIONS: readonly RoamListSection[] = [
  {
    id: 'earlier',
    title: 'Earlier conversations',
    // They belong to this computer's own workspace. An account keeps its own in the list above, and
    // never sees these.
    shown: ({ client, workspaceId }) => client.localAgentPort(workspaceId) !== undefined,
    list: lazy(() =>
      import('./earlier-list').then((module) => ({ default: module.EarlierConversationsList }))
    ),
    page: lazy(() =>
      import('./earlier-conversations').then((module) => ({
        default: module.EarlierConversationPage,
      }))
    ),
  },
]
