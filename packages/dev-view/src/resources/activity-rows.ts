// Keeps the Activity list's rows stable across re-reads. `activityRows`
// builds fresh objects on every read (elapsed time is stamped each time), so
// a keyed `<For>` used to unmount and remount every row, Stop button included,
// whenever the runs were re-read. Reconciling by run id keeps each row's DOM
// and updates only the fields that changed.
import { createComputed, type Accessor } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'

import type { ActivityRow } from './activity-model'

export function createActivityRowList(
  source: Accessor<readonly ActivityRow[]>
): Accessor<readonly ActivityRow[]> {
  const [rows, setRows] = createStore<ActivityRow[]>([])
  createComputed(() => setRows(reconcile([...source()], { key: 'id' })))
  return () => rows
}
