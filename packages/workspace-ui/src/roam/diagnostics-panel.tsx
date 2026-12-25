import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamDiagnostics, RoamDiagnosticsOps } from '@adea-ai/types/roam/diagnostics'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableNumericCell,
  TableRow,
} from '@adea-ai/ui/components/ui/table'
import { For, Show } from 'solid-js'

import { createRoamValue } from './live-value'

export function durationText(ms: number | null): string {
  if (ms === null) return 'Unknown'
  if (ms < 1000) return `${Math.round(ms)}\u00a0ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}\u00a0s`
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}\u00a0min\u00a0${seconds % 60}\u00a0s`
}

const tokens = (count: number | undefined) => count?.toLocaleString('en-US') ?? ''

export function diagnosticsSummary({ totals }: RoamDiagnostics): string {
  const sum = (pick: (total: RoamDiagnostics['totals'][number]) => number) =>
    totals.reduce((all, total) => all + pick(total), 0)
  const input = sum((total) => total.input + total.cacheRead + total.cacheWrite)
  const cached = input === 0 ? 0 : Math.round((sum((total) => total.cacheRead) / input) * 100)
  return `${tokens(input)} tokens in (${cached}% cached), ${tokens(sum((total) => total.output))} out`
}

/** How a chat's model and tool calls went. */
export function RoamRunDetails(props: {
  roam: RoamConnection<RoamDiagnosticsOps>
  session: string
  conversation?: string
}) {
  const diagnostics = createRoamValue<RoamDiagnosticsOps, 'diagnostics.watch'>(
    () => props.roam,
    'diagnostics.watch',
    () => ({
      session: props.session,
      ...(props.conversation ? { conversation: props.conversation } : {}),
    })
  )
  return (
    <div class="grid gap-3" data-roam-diagnostics="">
      <EmptyDescription>
        Times and token counts for each step, without messages, commands or results. Costs are in
        Usage.
      </EmptyDescription>
      <Show when={diagnostics.error()}>
        <div class="flex flex-wrap items-center gap-3">
          <EmptyDescription role="status">Couldn’t read this chat’s run details.</EmptyDescription>
          <Button type="button" variant="outline" size="sm" onClick={diagnostics.retry}>
            Try again
          </Button>
        </div>
      </Show>
      <Show
        when={diagnostics.value()}
        fallback={
          <Show when={!diagnostics.error()}>
            <LoadingSkeleton label="Reading run details" count={3} />
          </Show>
        }
      >
        {(shown) => (
          <Show
            when={shown().spans.length > 0}
            fallback={<EmptyDescription>No steps yet.</EmptyDescription>}
          >
            <p class="text-sm text-muted-foreground" role="status">
              {shown().state === 'working' ? 'Working. ' : ''}
              {diagnosticsSummary(shown())}
            </p>
            <div class="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Step</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead>
                      <span class="block text-end">Time</span>
                    </TableHead>
                    <TableHead>
                      <span class="block text-end">In</span>
                    </TableHead>
                    <TableHead>
                      <span class="block text-end">Cached</span>
                    </TableHead>
                    <TableHead>
                      <span class="block text-end">Out</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <For each={shown().spans.toReversed()} keyed={(span) => span.span}>
                    {(span) => {
                      const model = () => {
                        const now = span()
                        return now.kind === 'model' ? now : undefined
                      }
                      const name = () => {
                        const now = span()
                        return (now.kind === 'model' ? now.model : now.tool) ?? 'Unnamed'
                      }
                      return (
                        <TableRow data-roam-span={span().kind}>
                          <TableCell>
                            <span class="whitespace-nowrap">{name()}</span>
                          </TableCell>
                          <TableCell>{span().failed ? 'Failed' : 'Done'}</TableCell>
                          <TableNumericCell>{durationText(span().durationMs)}</TableNumericCell>
                          <TableNumericCell>{tokens(model()?.usage.input)}</TableNumericCell>
                          <TableNumericCell>{tokens(model()?.usage.cacheRead)}</TableNumericCell>
                          <TableNumericCell>{tokens(model()?.usage.output)}</TableNumericCell>
                        </TableRow>
                      )
                    }}
                  </For>
                </TableBody>
              </Table>
            </div>
            <Show when={shown().before !== null}>
              <EmptyDescription>Only the newest steps are listed.</EmptyDescription>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  )
}
