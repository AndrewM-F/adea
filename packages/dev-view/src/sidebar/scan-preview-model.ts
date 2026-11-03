/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0.
 *
 * Add/search presentation model for the contextual sidebar (#398): recent
 * authorized roots, monorepo scan previews, and the confirm-before-import
 * plan. Composition semantics follow the sidebar add flows substantially
 * translated from KiroCrew's ChatSidebar and Orca's AddRepoDialog (donor
 * audit #398); every runtime decision stays behind the authority commands.
 *
 * Pure model: no Solid, no I/O. Recommendations are previews requiring
 * confirmation — nothing here executes install/bootstrap commands, and the
 * authoritative duplicate/refusal decision always happens in the register.
 */
import type { ProjectScanEntry, ProjectScanPage } from '@adea-ai/types/dev-runtime'

export type ScanBookmarkRow = Readonly<{
  id: string
  label: string
  kind: 'directory' | 'repository'
  canonicalRoot: string
  state: string
}>

export type ScanPreviewRow = Readonly<{
  entry: ProjectScanEntry
  /** A live project already claims this name (the register confirms). */
  duplicate: boolean
}>

/** Flattened bookmark page items into sidebar rows, without guessing. */
export function bookmarkRows(items: readonly Record<string, unknown>[]): ScanBookmarkRow[] {
  return items.flatMap((raw) => {
    const id = raw.id
    const label = raw.label
    const canonicalRoot = raw.canonicalRoot
    const kind = raw.kind
    const state = raw.state
    if (
      typeof id !== 'string' ||
      typeof label !== 'string' ||
      typeof canonicalRoot !== 'string' ||
      (kind !== 'directory' && kind !== 'repository') ||
      typeof state !== 'string'
    )
      return []
    return [{ id, label, kind, canonicalRoot, state }]
  })
}

/** Case-insensitive duplicate projection for previews; the register's
 * bookmark-binding check remains the authoritative refusal. */
export function scanPreviews(
  page: Pick<ProjectScanPage, 'items'>,
  knownProjectNames: readonly string[]
): ScanPreviewRow[] {
  const known = new Set(knownProjectNames.map((name) => name.trim().toLowerCase()))
  return page.items.map((entry) => ({
    entry,
    duplicate: known.has(entry.name.trim().toLowerCase()),
  }))
}

/**
 * The scan-level diagnostics a member can act on. A partial scan or an
 * unreadable root changes what the preview shows, so those say so; the
 * remaining codes (manifest-less folders the walk passed, unsupported
 * .gitignore negations) are scanner internals that explain nothing the member
 * can fix, so they stay out of the dialog.
 */
export function scanNotice(diagnostics: readonly string[]): string | undefined {
  const notices: string[] = []
  if (diagnostics.includes('budget_exhausted'))
    notices.push('The scan stopped early, so some packages may be missing from this list.')
  if (diagnostics.includes('cancelled'))
    notices.push('The scan was cancelled, so some packages may be missing from this list.')
  if (diagnostics.includes('root_unreadable')) notices.push('This folder could not be read.')
  return notices.length > 0 ? notices.join(' ') : undefined
}

/**
 * The `dev.project.import` body for a scanned root. The register stores only
 * the binding, keyed by the cloud project id; a package's name belongs to the
 * cloud project record, never to the import body.
 */
export function importBodyFor(
  rootBookmarkId: string,
  projectId: string
): {
  projectId: string
  rootBookmarkId: string
} {
  return { projectId, rootBookmarkId }
}
