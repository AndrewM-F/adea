# @adea-ai/workspace-ui

Workspace presentation layer: the conventional (Agent view) workspace shell,
roster, conversation surface, tasks and Kanban board, plugins and skills dialog,
global rail, Home, settings, Pi Roam views, and `HostedAgentSim`, the iframe host
for the optional private engine. Consumes `@adea-ai/data` and `@adea-ai/state`;
never imports engine packages directly. The package has no root entry point;
import the subpaths listed in `package.json`.

`HostedAgentSim` embeds a separately hosted Agent Sim page over
`@adea-ai/spatial/sim-bridge`. The caller supplies the frame origin, the launch
grant and the frame URL. Without a valid origin it shows a "not set up" notice
and makes no request. Agent and Dev never read its state, so a failed or offline
sim cannot affect them.

Private message bodies and task objectives use the host's private-content
resolver. Resolved plaintext is shown only while its resolver, workspace, and
content reference still match. Switching items hides old plaintext immediately,
and later responses or failures from the previous request are ignored.

Navigation projection and selection live in `workspace-model`; mention parsing
and command-search matching live in `workspace-text-match`. Their separate module
boundaries keep text helpers out of Virtual navigation's eager chunk graph.

## Conversation presentation

The workspace keeps channel and thread queries, participant and artifact lookup,
read markers, drafts, private-content authorization, and message submission in its
app adapter. It composes the published `ConversationPane`, `MessageBody`,
`ThreadPanel`, `Message`, `Bubble`, and `Attachment` for transcript presentation.
Reading position is cached by channel as both a scroll offset and follow intent;
the shared scroller owns follow behavior while the workspace owns that identity
and restoration snapshot.

The global app container retains its rail in every view. Contextual sidebars use
one shared layout with view-owned content: Agent, Dev, and Virtual provide
navigation and utility content, Source control provides navigation only, and
Home, Kanban, Usage, App Library and the Room and Character designers hide both
sidebars and their toolbar toggles. New app views can replace the content without
rebuilding the rail, toolbar, resizing, or collapse behavior.

## Global rail

Fresh device preferences enable Agent and Dev only. App Library enables Virtual,
Kanban, Source control, Usage and installed apps through the shared persisted
order/hidden record (`rail-preferences`). Existing explicit choices survive
without a schema reset. A disabled destination falls back to an enabled app, or
to App Library when none is; it does not initialize optional views or hosted Sim
resources.

`globalWorkspaceRailSlots` supplies the rail content of the framework's app
shell: Home, the ordered views, App Library, Plugins and the account menu. Icons
and labels come from each app's definition. Views reorder by drag or by Alt with
Arrow Up or Arrow Down. The shell owns the rail itself, the product mark and the
search entry. The published `SideRailItem` owns active states, focus treatment
and tooltips; host CSS supplies positioning only.

Ctrl/Cmd+K opens workspace search over the view on screen, focuses the
pull-request search in Source control, and opens App Library search when Agent is
disabled. Workspace selection uses the published `WorkspaceSwitcher` in the top
bar.

Workspace search composes the published `Command` primitives for combobox and
listbox semantics, active-result selection, keyboard navigation, and focus
management. Built-in command filtering stays disabled so local fuzzy ranking,
authorized private results, and remote result ordering remain host-owned.

The account menu is the framework's shared menu, composed by the host. It opens
Updates after its menu focus cycle closes, and passes the persistent rail button
to the dialog so closing Updates restores focus without retaining a removed menu
item.

## Plugin marketplace

`PluginsDialog` composes the published
`@adea-ai/ui/components/composites/catalog-browser` for Discover, Installed,
search, category expansion, result details, and return focus. The workspace
provider remains authoritative for the verified catalog, install requests,
recovery state, permissions, and bundled app activation. The dialog switches
between Plugins and Skills, each with its own Discover and Installed tabs. App
Library is separate: it manages the rail's apps.

## Loading state

`WorkspaceSkeleton` renders six published `Skeleton` lines with app-owned
layout sizing. Their decorative bars stay hidden from assistive technology;
the labelled busy container describes the loading state. Motion uses the
shared reduced-motion contract.

Workspace dialogs import `ModalDialog` directly from the published
`@adea-ai/ui` package. Product hooks provide layout and workspace-specific
content; the shared component owns the overlay, header, close action, and
background containment. These controlled dialogs keep `modal={false}` for
their existing nonmodal interaction mode while the shared modal manages inert
background elements and restores their previous state on close or unmount.

Task and creation forms retain domain validation, labels, submission, and layout.
Published `Label`, `Input`, and `Textarea` own their typography, borders, padding,
shape, and focus treatment; host selectors must not replace those appearances.
Task details open in the published `Sheet`, preserving
dismissal and focus restoration.

## Settings navigation

Settings pages come from every registered app's `settingsPages` (Adea's own from
the built-in Settings app in `packages/apps`), in `orderSettingsPages` order. The
framework's `ApplicationSettings` owns the dialog, its navigation and the
Appearance section. Adea owns the page list, icons, `#settings/<id>` deep links,
panel content and the settings search field.

Voice settings show why the microphone is not allowed, from the desktop shell's
permission report, with a button to open the system's microphone settings where
the shell offers one.

Plugins detail fields use published `CatalogDetail sectionsLayout="columns"`: one padded outlined card, responsive stacking, and shared column dividers. The app supplies its capabilities, connection, bundle, and activation data without overriding shared section padding or borders.

An install or uninstall refusal shows as a toast. Late responses from a closed dialog or replaced provider cannot overwrite the reopened dialog.

Icon actions retain their shared ActionButton tooltips in both the inline sidebar and mobile modal navigation. The shared tooltip dismissal contract lets one Escape close navigation and restore the contextual-toggle focus, including after keyboard focus reveals a row action's explanation.

The navigation container leaves its outer edge unclipped so the shared pixel
resize handle receives pointer input along its full height. Content scrolling
and clipping belong to the inner sidebar content. Width changes persist after
pointer release and reload, alongside the keyboard resize path.

Workspace containers do not reset descendant controls' typography, focus outlines, disabled appearance, or SVG dimensions. Those contracts come from the published primitives and their size/variant props, consistently in the inline and virtual sidebars and the rest of the workspace.

## Settings provider failures

The local/private content health check treats synchronous host bridge failures
and asynchronous provider refusals as unavailable. A late result from a closed
dialog cannot change the reopened dialog's health state.

## Agent profile remediation

The roster preserves exact profile/version IDs and says to choose an approved,
compatible version when the pinned one is not available. A failed
availability check has its own unknown state and keeps the selected version.
Catalog availability does not imply runtime health or execution activity.

## Machines

Settings › Machines › Your machines lists this computer, SSH and direct machines,
and the machines paired through the account, with the devices that approve new
ones and the recovery key. Registration proof, reported node health, individual
connection health and freshness stay separate. Inspecting a machine changes no
execution selection or history authority. Closing the page or changing workspace
cancels unused queries and discards pages.

## Requested models for lead turns

The lead conversation's composer offers the lead model and its reasoning effort for the next saved message. A pick never changes the workspace defaults. Selecting "Default" asks for the workspace's default lead model by name; when the workspace has no ready default, the picker starts on the first ready model. Delegated agents use the workspace's model for tasks, set in Settings, and never inherit the lead choice. Models that are not ready stay listed, disabled, with their remedy.

At save, the choice resolves through the authenticated metadata API to an immutable reference and revision. Only those references enter the canonical intent, never credentials, account snapshots, or accepted execution pins. An ambiguous message retry retains the original resolved refs and key; a changed choice on the same key is refused. Changing workspace while a choice resolves invalidates it.

The mounted role-choice fixture uses scripted metadata/message HTTP. It is not evidence for provider, funding or child-allocation behavior in Control Plane.

## Workspace settings

Workspace General distinguishes the caller's stable personal root from additional
workspaces. The root keeps editable identity controls and explains persistence;
it never renders Delete workspace, even with a stale `canDelete` capability.
Home defaults to a home icon; additional workspace marks default to a box, and
the icon is chosen from a dropdown. The New workspace dialog creates additional
workspaces without account bindings.

Workspace General has no ordering controls. The per-member order is
still served by the reorder route and the database, but no settings control
changes it.

Active permanent workspace deletion is unavailable until a server-owned
cleanup-completion verifier exists. An additional workspace can be archived
instead. General shows the owner a disabled Delete workspace action that says
permanent delete isn't available yet; desktop headers or prepare intent cannot
authorize it. Pending/restarted retries keep cloud and remaining local data. Blank additional workspaces have no seeded bindings and
use the device default, which can be an existing CLI sign-in.
