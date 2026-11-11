/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0.
 *
 * The project picker's authorized-root rows and the `dev.project.import` body
 * (#398). Composition semantics follow the sidebar add flows substantially
 * translated from KiroCrew's ChatSidebar and Orca's AddRepoDialog (donor
 * audit #398); every runtime decision stays behind the authority commands.
 *
 * Pure model: no Solid, no I/O.
 */
export type ScanBookmarkRow = Readonly<{
  id: string
  label: string
  kind: 'directory' | 'repository'
  canonicalRoot: string
  state: string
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
