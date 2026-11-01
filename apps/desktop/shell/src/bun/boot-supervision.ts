// Boot-time supervision reconcile (M10 #185). Extracted from the shell entry so
// the boot behavior stays unit-testable: `bun/index.ts` opens the Electrobun
// window as a constructor side effect and cannot be imported by a test.
//
// After the composition holds the one supervision engine, `reconcileSupervisionAtBoot`
// reconciles the durable launch journal: a component launch persisted by a
// previous app run is ADOPTED through the full ownership re-proof (PID start
// identity + executable identity + the observable process group; the engine
// never clobbers a launch it already owns), or journaled as an UNADOPTABLE
// expected exit so no launch record dangles adoptable forever (spec "Local
// stack supervision"). A composition without an engine (no component manifest,
// or no verified scope yet) reconciles nothing.
import type { DevRuntimeHost } from '../dev-runtime'
import type { LaunchedRecord, SupervisionRecord } from '../supervision/records'

type BootReconcileComponent = Readonly<{
  componentId: string
  processRecordId: string
  generation: number
  pid: number
}>

export type BootReconcileOutcome =
  | { attempted: false }
  | {
      attempted: true
      /** Persisted launches the engine adopted (ownership re-proven). */
      adopted: readonly BootReconcileComponent[]
      /** Persisted launches journaled as unadoptable expected exits. */
      unadoptable: readonly BootReconcileComponent[]
      /** Persisted launches reconcile skipped (a live launch is already
       *  owned, or the component is not in this bundle's manifest). */
      skipped: readonly string[]
      /** Set when reconciliation itself failed; boot continues truthfully. */
      error?: string
    }

/** The latest launch per component with no later exit (the adoptable set). */
function latestLaunches(records: readonly SupervisionRecord[]): Map<string, LaunchedRecord> {
  const latest = new Map<string, LaunchedRecord>()
  for (const record of records) {
    if (record.kind === 'launched') latest.set(record.componentId, record)
    else latest.delete(record.componentId)
  }
  return latest
}

/**
 * The production boot reconcile (#185): reconciles the composed engine
 * against the persisted launch journal and reports, from durable facts
 * only, which launches were adopted, which were journaled unadoptable, and
 * which reconcile skipped. Never throws — a boot that cannot reconcile logs
 * and continues with the engine's own (unchanged) state.
 */
export async function reconcileSupervisionAtBoot(
  host: Pick<DevRuntimeHost, 'supervision' | 'supervisionRecords'>
): Promise<BootReconcileOutcome> {
  const supervisor = host.supervision
  if (!supervisor) return { attempted: false }
  let before: Map<string, LaunchedRecord>
  try {
    before = latestLaunches(host.supervisionRecords?.list() ?? [])
    await supervisor.reconcile()
  } catch (error) {
    return {
      attempted: true,
      adopted: [],
      unadoptable: [],
      skipped: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const after = host.supervisionRecords?.list() ?? []
  // The snapshot's launch view carries no processRecordId, so the outcome is
  // derived from the engine's own adoption audit (exact reconcile details)
  // joined against the journal — durable facts only.
  const adoptionAudit = supervisor
    .audit()
    .filter((event) => event.kind === 'adoption' && event.generation !== null)
  const adopted: BootReconcileComponent[] = []
  const unadoptable: BootReconcileComponent[] = []
  const skipped: string[] = []
  for (const [componentId, record] of before) {
    const snapshot = supervisor
      .snapshot()
      .components.find((component) => component.id === componentId)
    const engineAdopted = adoptionAudit.some(
      (event) =>
        event.componentId === componentId &&
        event.generation === record.generation &&
        event.detail === 'persisted launch adopted after restart'
    )
    if (
      engineAdopted &&
      snapshot?.state === 'running' &&
      snapshot.launch?.identity.pid === record.identity.pid
    ) {
      adopted.push({
        componentId,
        processRecordId: record.processRecordId,
        generation: record.generation,
        pid: record.identity.pid,
      })
      continue
    }
    const journaledExit = after.some(
      (entry) =>
        entry.kind === 'exited' &&
        entry.componentId === componentId &&
        entry.processRecordId === record.processRecordId &&
        entry.expected
    )
    if (journaledExit) {
      unadoptable.push({
        componentId,
        processRecordId: record.processRecordId,
        generation: record.generation,
        pid: record.identity.pid,
      })
      continue
    }
    skipped.push(componentId)
  }
  return { attempted: true, adopted, unadoptable, skipped }
}
