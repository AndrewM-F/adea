import type { TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'

const EMPTY_SUMMARY = { counts: '0 0', waiting: false }
const summaries = new WeakMap<
  readonly TaskOverviewItem[],
  Readonly<{ counts: string; waiting: boolean }>
>()

/** One scan of the list gives both the counts and whether anything waits on the person. */
export function summarizeTaskItems(
  items: readonly TaskOverviewItem[]
): Readonly<{ counts: string; waiting: boolean }> {
  if (items.length === 0) return EMPTY_SUMMARY
  const known = summaries.get(items)
  if (known) return known
  let working = 0
  let needsInput = 0
  const count = items.length
  for (let index = 0; index < count; index += 1) {
    const { status } = items[index]!
    if (status === 'working') working += 1
    else if (status === 'needs_input') needsInput += 1
  }
  const summary = { counts: `${working} ${needsInput}`, waiting: needsInput > 0 }
  summaries.set(items, summary)
  return summary
}
