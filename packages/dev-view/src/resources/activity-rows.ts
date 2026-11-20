// Keeps the Activity list's rows stable across re-reads. `activityRows`
// builds fresh objects on every read (elapsed time is stamped each time), so
// a keyed `<For>` used to unmount and remount every row, Stop button included,
// whenever the runs were re-read. A projection reconciles by run id, which
// keeps each row's DOM and updates only the fields that changed.
import { createProjection, type Accessor } from 'solid-js'

import type { ActivityRow } from './activity-model'

export function createActivityRowList(
  source: Accessor<readonly ActivityRow[]>
): Accessor<readonly ActivityRow[]> {
  const rows = createProjection<ActivityRow[]>(() => [...source()], [], { key: 'id' })
  return () => rows
}
