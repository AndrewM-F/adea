import { Smartphone } from '@lucide/solid'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'

/** A machine asks its person about this device; the code is what both screens must show. */
export function WaitingForApproval(props: { title: string; code: string }) {
  return (
    <div class="flex flex-col items-center gap-4 px-4 py-8 text-center">
      <Smartphone class="text-muted-foreground size-8" aria-hidden="true" />
      <h2 class="text-lg font-semibold">{props.title}</h2>
      <p class="font-mono text-xl font-semibold select-text">
        <span class="sr-only">This device’s code: </span>
        {props.code}
      </p>
      <p class="text-muted-foreground max-w-sm text-sm">
        Your machine asks whether to let this device in. Approve it there only if it shows this
        code.
      </p>
      <p class="text-muted-foreground flex items-center gap-2 text-sm" role="status">
        <Spinner size="inline" label="Waiting" />
        Waiting for approval
      </p>
    </div>
  )
}
