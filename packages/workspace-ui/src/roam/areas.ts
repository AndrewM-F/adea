// Where each area of Roam adds its views. An area adds one entry to the list it needs and nothing
// else: the button, the frame, the title and the close control are drawn for it. Load components
// lazily, so that a closed view costs nothing, and keep each list in the order of the titles.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RoamConversationOps } from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { LucideIcon } from '@lucide/solid'
import type { Component } from 'solid-js'

/** The operations the session view itself uses. An area's own come with its entry below. */
export type RoamAgentOps = RoamConversationOps & RoamPlaceOps & RoamSessionOps

export type RoamViewProps<Ops> = Readonly<{
  roam: RoamConnection<Ops>
  /** The session, which is also the place its files, documents and terminals belong to. */
  session: string
  /** The conversation shown: the session's own, or one of its subagents. */
  conversation: string
}>

type RoamEntryOf<Ops> = Readonly<{
  id: string
  title: string
  component: Component<RoamViewProps<Ops>>
}>

/** A view that opens beside the conversation, from a button in its header. */
export type RoamSideView = RoamEntryOf<RoamAgentOps> & Readonly<{ icon: LucideIcon }>

/** An entry of an area that knows only its own operations. */
export const roamSideView = <Ops>(
  view: RoamEntryOf<Ops> & Readonly<{ icon: LucideIcon }>
): RoamSideView => view as unknown as RoamSideView

export const ROAM_SIDE_VIEWS: readonly RoamSideView[] = []

/** A control in the bar under the message field, after the model. */
export type RoamComposerItem = RoamEntryOf<RoamAgentOps>

export const roamComposerItem = <Ops>(item: RoamEntryOf<Ops>): RoamComposerItem =>
  item as unknown as RoamComposerItem

export const ROAM_COMPOSER_ITEMS: readonly RoamComposerItem[] = []

/** What a section opened: the id is its own, `message` a place in it. */
export type RoamListItem = Readonly<{ id: string; message?: string }>
type InWorkspace = Readonly<{ client: AgentHqApiClient; workspaceId: string }>

/** A list below the Roam sessions in the sidebar, and what shows in place of a session. */
export type RoamListSection = Readonly<{
  id: string
  title: string
  list: Component<
    InWorkspace & Readonly<{ selected: string | undefined; onOpen: (item: RoamListItem) => void }>
  >
  page: Component<InWorkspace & Readonly<{ item: RoamListItem; onBack: () => void }>>
}>

export const ROAM_LIST_SECTIONS: readonly RoamListSection[] = []
