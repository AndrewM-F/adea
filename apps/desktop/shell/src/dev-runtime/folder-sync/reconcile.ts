// What one round does to each file (adea#317): a three-way comparison of this computer's folder,
// the other machine's folder and the base, which is what both held after the last round that
// settled the file. Pure, so every rule is tested on its own.
//
// - Both the same: nothing moves; the base takes their version (or forgets a file both deleted).
// - One changed since the base: its change goes to the other (a delete included).
// - Both changed, differently: if one deleted it, the other's edit wins and comes back (an edit is
//   never lost to a delete); otherwise it is a conflict, and the round keeps both versions.
// Only content counts: a copy carries its source's executable bit, but a bit alone is never a
// change, since Windows cannot hold one and would otherwise clear it everywhere.

/** One file as a manifest lists it. */
export type FileFacts = Readonly<{ h: string; s: number; x?: boolean }>
/** One file as the base remembers it. */
export type BaseFacts = Readonly<{ h: string; x?: boolean }>

export type SyncStep =
  /** Copy this computer's file to the other machine, replacing `remote` (or nothing). */
  | Readonly<{ kind: 'push'; path: string; local: FileFacts; remote?: FileFacts }>
  /** Copy the other machine's file here, replacing `local` (or nothing). */
  | Readonly<{ kind: 'pull'; path: string; remote: FileFacts; local?: FileFacts }>
  | Readonly<{ kind: 'delete_remote'; path: string; remote: FileFacts }>
  | Readonly<{ kind: 'delete_local'; path: string; local: FileFacts }>
  /** Both hold the same thing: only the base changes. */
  | Readonly<{ kind: 'settled'; path: string; facts?: BaseFacts }>
  | Readonly<{ kind: 'conflict'; path: string; local: FileFacts; remote: FileFacts }>

const same = (left?: BaseFacts, right?: BaseFacts) =>
  left === undefined || right === undefined ? left === right : left.h === right.h

const baseOf = (facts?: FileFacts): BaseFacts | undefined =>
  facts ? { h: facts.h, ...(facts.x ? { x: true } : {}) } : undefined

/** The steps for every path any side knows, in path order. */
export function planSync(input: {
  base: ReadonlyMap<string, BaseFacts>
  local: ReadonlyMap<string, FileFacts>
  remote: ReadonlyMap<string, FileFacts>
  /** Paths neither side may touch this round (too large on either machine). */
  skip?: ReadonlySet<string>
}): SyncStep[] {
  const paths = new Set([...input.base.keys(), ...input.local.keys(), ...input.remote.keys()])
  const steps: SyncStep[] = []
  for (const path of [...paths].toSorted()) {
    if (input.skip?.has(path)) continue
    const base = input.base.get(path)
    const local = input.local.get(path)
    const remote = input.remote.get(path)
    if (same(local, remote)) {
      if (!same(base, local))
        steps.push({ kind: 'settled', path, ...(local ? { facts: baseOf(local) } : {}) })
      continue
    }
    if (same(local, base)) {
      steps.push(
        remote
          ? { kind: 'pull', path, remote, ...(local ? { local } : {}) }
          : { kind: 'delete_local', path, local: local! }
      )
      continue
    }
    if (same(remote, base)) {
      steps.push(
        local
          ? { kind: 'push', path, local, ...(remote ? { remote } : {}) }
          : { kind: 'delete_remote', path, remote: remote! }
      )
      continue
    }
    // Both changed since the base, differently.
    if (!local) steps.push({ kind: 'pull', path, remote: remote! })
    else if (!remote) steps.push({ kind: 'push', path, local })
    else steps.push({ kind: 'conflict', path, local, remote })
  }
  return steps
}
