import { notify } from '@adea-ai/app-ui/lib/notify'

import {
  automationRunToast,
  type AutomationPayerRequest,
  type AutomationRunNowOutcome,
} from './automation-run-now'

/** A Run now waiting on its payer gate: the request the dialog shows, and its answer. */
export type PayerGate = Readonly<{
  request: AutomationPayerRequest
  answer: (confirmed: boolean) => void
}>

/** Opens the payer gate for one run and resolves with the person's answer. */
export function askPayer(
  open: (gate: PayerGate | undefined) => void,
  request: AutomationPayerRequest
): Promise<boolean> {
  return new Promise<boolean>((resolve) =>
    open({
      request,
      answer: (confirmed) => {
        open(undefined)
        resolve(confirmed)
      },
    })
  )
}

/** Says how Run now ended, as a toast (never inline text). */
export function showRunToast(name: string, outcome: AutomationRunNowOutcome): void {
  const toast = automationRunToast(name, outcome)
  if (toast) notify(toast.tone, toast.title)
}
