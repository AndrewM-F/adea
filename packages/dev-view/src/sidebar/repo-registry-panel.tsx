/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0.
 *
 * Sidebar repository registry surface (#398 follow-up client wiring). The
 * panel reads the authoritative registry through the authenticated command
 * path only — `dev.project.list`, `dev.repo.list`, `dev.project.bookmarks`,
 * and `dev.repo.credentialRefs` — and decodes every reply item through the
 * strict provider-owned decoders before rendering; a success value that fails
 * strict decode fails closed as a registry error, never as a guessed row.
 *
 * Mutations are explicit user actions:
 *  - `dev.repo.adopt` re-proves a binding under an owner-picked authorized
 *    bookmark (the binding's own bookmark is the default; never a path).
 *  - `dev.repo.authorize` binds a vaulted credential reference to the remote
 *    host; the picker lists `CredentialRef` ids only — secret material never
 *    enters the client.
 *  - `dev.repo.inspect` / `dev.repo.refresh` surface the typed lifecycle
 *    (`stale`/`unavailable` are truths, not failures to hide).
 *  - `dev.repo.remove` forgets one adopted record behind an explicit confirm
 *    gate (the owner's undo for an unwanted auto- or manual adoption): only
 *    the registry record is dropped — the project, its bindings, and every
 *    worktree record stay — and the row returns to the binding-only state.
 *    Auto-adoption never re-runs for it: adoption happens on import and
 *    creation, never as a reconciler.
 *  - `dev.project.archive` flips the navigation lifecycle behind the same
 *    explicit confirmation gate the archive shelf uses; refusals (live
 *    sessions, stale version) surface as typed non-blocking notices.
 * A runtime without the registry providers answers `capability_unavailable`;
 * the panel renders that typed state instead of dead controls. This module
 * rides its own lazy chunk (client budget), so it stays dependency-light.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type {
  CredentialRef,
  DevCommand,
  DevError,
  DevOperation,
  DevReply,
  RootBookmark,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  decodeCredentialRef,
  decodeProject,
  decodeRepo,
  decodeRepoInspection,
  decodeRootBookmark,
} from '@adea-ai/types/dev-runtime-registry-dto'
import { For, Show, createEffect, createSignal, onSettled } from 'solid-js'

import { buildDevCommand } from '../browser/command'
import { devProjectDisplayName, type DevProjectNames } from '../platform'
import {
  archiveNoticeForError,
  beginRegistryLoad,
  cancelPendingArchive,
  cancelPendingRemove,
  confirmPendingArchive,
  confirmPendingRemove,
  credentialRefsForHost,
  defaultAdoptBookmarkId,
  expectedRepoVersion,
  inspectionLine,
  lifecycleBadge,
  projectBindings,
  registryError,
  registryReady,
  registryUnavailable,
  registryUnavailableNotice,
  removeConfirmLine,
  removeNoticeForError,
  repoBaseName,
  repoCommandNotice,
  repoRows,
  removable,
  requestArchive,
  requestRemove,
  type RepoRegistryRow,
  type RepoRegistryState,
} from './repo-registry-model'
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { dismissNotice, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { Badge, type BadgeProps } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'

export type RepoRegistryPanelProps = Readonly<{
  scope: Scope
  execute(command: DevCommand): Promise<DevReply>
  announce(message: string): void
  /** Cloud project names keyed by project id; absent names show the short id. */
  projectNames?: DevProjectNames
  /** The one project to show, as its settings do; absent, every project and repository. */
  projectId?: string
}>

/** The lifecycle tone drawn with the published badge rung: success stays
 *  success, a failed probe is destructive, and the in-flight tones (authorizing,
 *  refreshing) ride the informational tint. */
const LIFECYCLE_BADGE_VARIANT: Record<
  'success' | 'failure' | 'progress' | 'plain',
  NonNullable<BadgeProps['variant']>
> = {
  success: 'success',
  failure: 'destructive',
  progress: 'info',
  plain: 'outline',
}

type Notice = Readonly<{ tone: 'status' | 'alert'; text: string }>

export function RepoRegistryPanel(props: RepoRegistryPanelProps) {
  const [state, setState] = createSignal<RepoRegistryState>(beginRegistryLoad())
  const [bookmarks, setBookmarks] = createSignal<readonly RootBookmark[]>([])
  const [credentials, setCredentials] = createSignal<readonly CredentialRef[]>([])
  const [notice, setNotice] = createSignal<Notice>()
  createEffect(notice, (shown) => {
    if (!shown) {
      dismissNotice('repo-registry')
      return
    }
    const notify = shown.tone === 'alert' ? notifyError : notifyInfo
    notify(shown.text, { key: 'repo-registry' })
  })
  const [adoptPickerRepo, setAdoptPickerRepo] = createSignal('')
  const [adoptBookmarkId, setAdoptBookmarkId] = createSignal('')
  const [authorizePickerRepo, setAuthorizePickerRepo] = createSignal('')
  const [authorizeCredentialId, setAuthorizeCredentialId] = createSignal('')
  const [busy, setBusy] = createSignal('')

  // A row's buttons give way to its question or picker and back, are disabled while a command
  // runs, and are drawn again after every read. The keyboard's place follows them in its row.
  let rows: HTMLDivElement | undefined
  const control = (id: string, name?: string) => () => {
    const entry = [
      ...(rows?.querySelectorAll<HTMLElement>('[data-repo-id], [data-project-id]') ?? []),
    ].find((item) => item.dataset.repoId === id || item.dataset.projectId === id)
    return (
      (name ? entry?.querySelector<HTMLElement>(`[data-control="${name}"]`) : undefined) ??
      entry?.querySelector<HTMLElement>('button:not(:disabled)')
    )
  }
  /** The command under way: its button's `data-control`, a colon and the row's id. */
  let running = ''
  const holdBusy = keepFocusWhile(setBusy, () => {
    const [name, id = ''] = running.split(':')
    return control(id, name)()
  })

  /** One authenticated registry read; items pass their strict decoder. */
  const readRegistryPage = async <T,>(
    operation: DevOperation,
    body: Record<string, unknown>,
    decodeItem: (value: unknown) => T
  ): Promise<readonly T[]> => {
    const command = buildDevCommand({ operation, scope: props.scope, body })
    const reply = await props.execute(command)
    if (!reply.ok) throw reply.error
    const page = reply.value as { items: readonly unknown[] }
    return page.items.map((item) => decodeItem(item))
  }

  const withBusy = async (key: string, run: () => Promise<void>): Promise<void> => {
    if (busy() !== '') return
    running = key
    holdBusy(key)
    try {
      await run()
    } finally {
      holdBusy('')
    }
  }

  const load = async (): Promise<void> => {
    try {
      const [projects, repos, roots, refs] = await Promise.all([
        readRegistryPage('dev.project.list', {}, decodeProject),
        readRegistryPage('dev.repo.list', {}, decodeRepo),
        readRegistryPage('dev.project.bookmarks', {}, decodeRootBookmark),
        readRegistryPage('dev.repo.credentialRefs', {}, decodeCredentialRef),
      ])
      setBookmarks(roots)
      setCredentials(refs)
      const listed = repoRows(projectBindings(projects, props.projectNames), repos)
      const only = props.projectId
      setState(
        only === undefined
          ? registryReady(listed, projects)
          : registryReady(
              listed.filter((row) => row.projects.some((project) => project.id === only)),
              projects.filter((project) => project.id === only)
            )
      )
    } catch (error) {
      if (error instanceof TypeError) {
        // A strict decoder refused a success value: fail closed, never render.
        setState(registryError('registry data failed strict decode', state()))
        setNotice({ tone: 'alert', text: 'Registry data failed strict decoding.' })
        return
      }
      const refused = error as { code?: string }
      const code = typeof refused.code === 'string' ? refused.code : 'unavailable'
      setState(registryUnavailable(registryUnavailableNotice(code)))
    }
  }

  onSettled(() => {
    void load()
  })

  /** A refused repository command: say why, and reload so a retry binds the version the
   * register holds now (the stale-version notice says the view reloaded). */
  const refused = async (operation: string, error: DevError): Promise<void> => {
    setNotice({ tone: 'alert', text: repoCommandNotice(operation, error) })
    await load()
  }

  const openAdoptPicker = (row: RepoRegistryRow) => {
    setAdoptPickerRepo(row.repoId)
    setAdoptBookmarkId(defaultAdoptBookmarkId(row, bookmarks()))
    setAuthorizePickerRepo('')
    setNotice(undefined)
    focusWhenDrawn(control(row.repoId, 'bookmark'))
  }

  const adopt = (row: RepoRegistryRow) =>
    void withBusy(`adopt:${row.repoId}`, async () => {
      const rootBookmarkId = adoptBookmarkId()
      if (rootBookmarkId === '') {
        setNotice({ tone: 'alert', text: 'Pick an authorized repository bookmark first.' })
        return
      }
      // The initial version of a not-yet-materialized binding is 1; an
      // adopted record re-proofs at its current version.
      const expectedVersion = expectedRepoVersion(row)
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.repo.adopt',
          scope: props.scope,
          body: { repoId: row.repoId, rootBookmarkId, expectedVersion },
          resource: { kind: 'repository', id: row.repoId, generation: expectedVersion },
        })
      )
      if (!reply.ok) return refused('Adopt', reply.error)
      decodeRepo(reply.value)
      setAdoptPickerRepo('')
      props.announce(`Repository ${repoBaseName(row.canonicalRoot)} adopted.`)
      await load()
    })

  const openAuthorizePicker = (row: RepoRegistryRow) => {
    const host = row.record?.remote?.host
    if (host === undefined) return
    setAuthorizePickerRepo(row.repoId)
    setAuthorizeCredentialId(credentialRefsForHost(credentials(), host)[0]?.id ?? '')
    setAdoptPickerRepo('')
    setNotice(undefined)
  }

  const authorize = (row: RepoRegistryRow) =>
    void withBusy(`authorize:${row.repoId}`, async () => {
      const host = row.record?.remote?.host
      const credentialRefId = authorizeCredentialId()
      if (host === undefined || credentialRefId === '') {
        setNotice({
          tone: 'alert',
          text: `No ready vault credential is available for ${host ?? 'the remote host'}.`,
        })
        return
      }
      const expectedVersion = expectedRepoVersion(row)
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.repo.authorize',
          scope: props.scope,
          body: { repoId: row.repoId, credentialRefId, expectedVersion },
          resource: { kind: 'repository', id: row.repoId, generation: expectedVersion },
        })
      )
      if (!reply.ok) return refused('Authorize', reply.error)
      decodeRepo(reply.value)
      setAuthorizePickerRepo('')
      props.announce(`Credential bound for ${repoBaseName(row.canonicalRoot)}.`)
      await load()
    })

  const inspect = (row: RepoRegistryRow) =>
    void withBusy(`inspect:${row.repoId}`, async () => {
      const expectedVersion = expectedRepoVersion(row)
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.repo.inspect',
          scope: props.scope,
          body: { repoId: row.repoId },
          resource: { kind: 'repository', id: row.repoId, generation: expectedVersion },
        })
      )
      if (!reply.ok) return refused('Inspect', reply.error)
      const inspection = decodeRepoInspection(reply.value)
      setState((current) => ({
        ...current,
        rows: current.rows.map((entry) =>
          entry.repoId === row.repoId ? { ...entry, inspection } : entry
        ),
      }))
      props.announce(`Inspected ${repoBaseName(row.canonicalRoot)}: ${inspectionLine(inspection)}`)
    })

  const refresh = (row: RepoRegistryRow) =>
    void withBusy(`refresh:${row.repoId}`, async () => {
      const expectedVersion = expectedRepoVersion(row)
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.repo.refresh',
          scope: props.scope,
          body: { repoId: row.repoId, expectedVersion },
          resource: { kind: 'repository', id: row.repoId, generation: expectedVersion },
        })
      )
      if (!reply.ok) return refused('Refresh', reply.error)
      const repo = decodeRepo(reply.value)
      // A stale or unavailable lifecycle is typed truth, not hidden failure.
      setNotice({
        tone: repo.lifecycle === 'ready' ? 'status' : 'alert',
        text:
          repo.lifecycle === 'ready'
            ? `Refreshed ${repoBaseName(row.canonicalRoot)}; remote re-proven.`
            : `Refreshed ${repoBaseName(row.canonicalRoot)}: remote could not be re-proven (${repo.lifecycle}).`,
      })
      await load()
    })

  // Owner removal (owner request): forget one adopted registry record. Only
  // the record is dropped — the project, its bindings, and every worktree
  // record stay, and the row returns to the honest binding-only state.
  // Auto-adoption never re-runs for it: adoption happens on import/creation,
  // never as a reconciler, so removal is permanent until a manual Adopt.
  const remove = (row: RepoRegistryRow) =>
    void withBusy(`remove:${row.repoId}`, async () => {
      const expectedVersion = expectedRepoVersion(row)
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.repo.remove',
          scope: props.scope,
          body: { repoId: row.repoId, expectedVersion },
          resource: { kind: 'repository', id: row.repoId, generation: expectedVersion },
        })
      )
      if (!reply.ok) {
        setNotice({ tone: 'alert', text: removeNoticeForError(reply.error) })
        await load()
        return
      }
      decodeRepo(reply.value)
      props.announce(
        `Removed ${repoBaseName(row.canonicalRoot)} from the registry; its project stays bound.`
      )
      await load()
    })

  const confirmArchive = (projectId: string) => {
    const commit = confirmPendingArchive(state())
    setState(commit.state)
    const project = state().projects.find((entry) => entry.id === projectId)
    if (!project) return
    void withBusy(`archive:${project.id}`, async () => {
      const archived = project.lifecycle !== 'archived'
      const reply = await props.execute(
        buildDevCommand({
          operation: 'dev.project.archive',
          scope: props.scope,
          body: { projectId: project.id, expectedVersion: project.version, archived },
          resource: { kind: 'project', id: project.id, generation: project.version },
        })
      )
      if (!reply.ok) {
        setNotice({ tone: 'alert', text: archiveNoticeForError(reply.error) })
        await load()
        return
      }
      decodeProject(reply.value)
      props.announce(
        `${devProjectDisplayName(project.id, props.projectNames)} ${archived ? 'archived' : 'restored'}; navigation only, nothing was stopped or deleted.`
      )
      await load()
    })
  }

  return (
    <Collapsible>
      <CollapsibleTrigger
        class="w-full justify-start"
        // The trigger is drawn as a Button and keeps the Button's slot, as it did under Kobalte.
        render={(part) => <Button {...part} data-slot="button" variant="ghost" size="sm" />}
      >
        <Text variant="overline">Repositories</Text>
        <Show when={state().rows.length > 0}>
          <span class="ms-auto text-xs text-muted-foreground tabular-nums">
            {state().rows.length}
          </span>
        </Show>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div
          class="flex flex-col gap-2 pt-2"
          ref={(element) => {
            rows = element
          }}
        >
          <Show
            when={state().status === 'ready' || state().status === 'error'}
            fallback={
              <Show
                when={state().status !== 'loading'}
                fallback={<LoadingSkeleton label="Loading repository registry" count={2} />}
              >
                <Text variant="caption" tone="muted" role="status">
                  {state().reason ?? 'Repositories are unavailable.'}
                </Text>
              </Show>
            }
          >
            <Show
              when={state().rows.length > 0}
              fallback={
                <Text variant="caption" tone="muted">
                  No repository bindings yet. Import a project first.
                </Text>
              }
            >
              <ItemGroup listLabel="Registered repositories">
                <For each={state().rows}>
                  {(row) => {
                    const badge = () => lifecycleBadge(row.lifecycle)
                    const host = () => row.record?.remote?.host
                    const pickerCredentials = () =>
                      host() === undefined ? [] : credentialRefsForHost(credentials(), host()!)
                    return (
                      <ItemGroupEntry
                        variant="outline"
                        data-repo-id={row.repoId}
                        trailing={
                          <Badge
                            size="sm"
                            variant={LIFECYCLE_BADGE_VARIANT[badge().tone ?? 'plain']}
                          >
                            {badge().label}
                          </Badge>
                        }
                      >
                        <ItemTitle title={row.canonicalRoot}>
                          <span class="flex min-w-0 items-baseline gap-2">
                            <span class="truncate">{repoBaseName(row.canonicalRoot)}</span>
                            <Show when={row.record?.remote}>
                              <span class="min-w-1/4 flex-1 truncate text-xs font-normal text-muted-foreground">
                                {row.record?.remote?.displayUrl}
                                <Show when={row.record?.defaultRef}>
                                  {' '}
                                  · {row.record?.defaultRef}
                                </Show>
                              </span>
                            </Show>
                          </span>
                        </ItemTitle>
                        <Show when={row.inspection}>
                          <ItemDescription clamp={false} role="status">
                            {inspectionLine(row.inspection!)}
                          </ItemDescription>
                        </Show>
                        <Show
                          when={adoptPickerRepo() === row.repoId}
                          fallback={
                            <Show
                              when={state().pendingRemoveRepoId === row.repoId}
                              fallback={
                                <div class="flex flex-wrap items-center gap-1">
                                  <Show
                                    when={row.lifecycle === 'binding-only'}
                                    fallback={
                                      <>
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="sm"
                                          disabled={busy() !== ''}
                                          data-control="inspect"
                                          onClick={() => void inspect(row)}
                                        >
                                          Inspect
                                        </Button>
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="sm"
                                          disabled={busy() !== ''}
                                          data-control="refresh"
                                          onClick={() => void refresh(row)}
                                        >
                                          Refresh
                                        </Button>
                                        <Show when={host() !== undefined}>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            disabled={busy() !== ''}
                                            data-control="authorize"
                                            onClick={() => openAuthorizePicker(row)}
                                          >
                                            Authorize…
                                          </Button>
                                        </Show>
                                        <Show when={removable(row)}>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            disabled={busy() !== ''}
                                            data-control="remove"
                                            onClick={() => {
                                              setState(requestRemove(state(), row.repoId))
                                              focusWhenDrawn(control(row.repoId, 'keep'))
                                            }}
                                          >
                                            Remove…
                                          </Button>
                                        </Show>
                                      </>
                                    }
                                  >
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={busy() !== ''}
                                      onClick={() => openAdoptPicker(row)}
                                    >
                                      Adopt…
                                    </Button>
                                  </Show>
                                </div>
                              }
                            >
                              <div
                                class="flex flex-wrap items-center gap-1.5"
                                role="group"
                                aria-label={`Confirm removing ${repoBaseName(row.canonicalRoot)}`}
                              >
                                <Text variant="caption">
                                  {removeConfirmLine(row.canonicalRoot)}
                                </Text>
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="sm"
                                  disabled={busy() !== ''}
                                  onClick={() => {
                                    const commit = confirmPendingRemove(state())
                                    setState(commit.state)
                                    if (commit.repoId !== undefined) void remove(row)
                                  }}
                                >
                                  Remove
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-control="keep"
                                  onClick={() => {
                                    setState(cancelPendingRemove(state()))
                                    focusWhenDrawn(control(row.repoId, 'remove'))
                                  }}
                                >
                                  Keep
                                </Button>
                              </div>
                            </Show>
                          }
                        >
                          <div
                            class="flex flex-wrap items-center gap-1.5"
                            role="group"
                            aria-label="Adopt repository"
                          >
                            <Label>
                              <span class="sr-only">Authorized bookmark for adoption</span>
                              <NativeSelect
                                data-control="bookmark"
                                value={adoptBookmarkId()}
                                onChange={(event) => setAdoptBookmarkId(event.currentTarget.value)}
                                options={bookmarks()
                                  .filter(
                                    (bookmark) =>
                                      bookmark.state === 'active' && bookmark.kind === 'repository'
                                  )
                                  .map((bookmark) => ({
                                    value: bookmark.id,
                                    label: bookmark.label,
                                  }))}
                              />
                            </Label>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy() !== ''}
                              onClick={() => void adopt(row)}
                            >
                              Adopt
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setAdoptPickerRepo('')
                                focusWhenDrawn(control(row.repoId))
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </Show>
                        <Show when={authorizePickerRepo() === row.repoId}>
                          <div
                            class="flex flex-wrap items-center gap-1.5"
                            role="group"
                            aria-label="Authorize credential"
                          >
                            <Label>
                              <span class="sr-only">Vault credential reference</span>
                              <NativeSelect
                                value={authorizeCredentialId()}
                                onChange={(event) =>
                                  setAuthorizeCredentialId(event.currentTarget.value)
                                }
                                options={pickerCredentials().map((ref) => ({
                                  value: ref.id,
                                  label: `${ref.label} (${ref.kind})`,
                                }))}
                              />
                            </Label>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy() !== '' || authorizeCredentialId() === ''}
                              onClick={() => void authorize(row)}
                            >
                              Authorize
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setAuthorizePickerRepo('')
                                focusWhenDrawn(control(row.repoId, 'authorize'))
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </Show>
                      </ItemGroupEntry>
                    )
                  }}
                </For>
              </ItemGroup>
            </Show>
            <Show when={state().projects.length > 0}>
              <ItemGroup label="Project archive">
                <For each={state().projects}>
                  {(project) => {
                    const archived = () => project.lifecycle === 'archived'
                    const pending = () => state().pendingArchiveProjectId === project.id
                    const name = () => devProjectDisplayName(project.id, props.projectNames)
                    return (
                      <ItemGroupEntry
                        variant="outline"
                        data-project-id={project.id}
                        trailing={
                          <Show when={!pending()}>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy() !== ''}
                              onClick={() => {
                                setState(requestArchive(state(), project.id))
                                focusWhenDrawn(control(project.id, 'keep'))
                              }}
                            >
                              {archived() ? 'Unarchive' : 'Archive…'}
                            </Button>
                          </Show>
                        }
                      >
                        <ItemTitle title={name()}>{name()}</ItemTitle>
                        {/* Under the name, not beside it: the question and its answers would
                            leave a narrow row no room to say which project they are about. */}
                        <Show when={pending()}>
                          <div
                            class="flex flex-wrap items-center gap-1.5"
                            role="group"
                            aria-label={`Confirm ${archived() ? 'unarchiving' : 'archiving'} ${name()}`}
                          >
                            <Text variant="caption">
                              {archived() ? 'Unarchive this project?' : 'Archive this project?'}
                            </Text>
                            <Button
                              type="button"
                              variant={archived() ? 'outline' : 'destructive'}
                              size="sm"
                              disabled={busy() !== ''}
                              onClick={() => confirmArchive(project.id)}
                            >
                              {archived() ? 'Unarchive' : 'Archive'}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              data-control="keep"
                              onClick={() => {
                                setState(cancelPendingArchive(state()))
                                focusWhenDrawn(control(project.id))
                              }}
                            >
                              Keep
                            </Button>
                          </div>
                        </Show>
                      </ItemGroupEntry>
                    )
                  }}
                </For>
              </ItemGroup>
            </Show>
          </Show>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
