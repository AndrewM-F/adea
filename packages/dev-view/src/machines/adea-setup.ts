/*
 * Setting Adea up on an SSH machine (dev.machine.adeaSetup): the two choices, the steps they make,
 * and the run through them. Each step is one operation the desktop runs over the machine's SSH
 * connection; the run stops at a failure with its message and Retry starts again at that step.
 * Signing in through Adea Connect waits for the person: they approve on this computer and paste
 * the return link the page shows. Solid signals, no DOM.
 */
import type {
  MachineAdeaConnect,
  MachineAdeaInstall,
  MachineAdeaStep,
  MachineAdeaStepName,
} from '@adea-ai/types/dev-runtime'
import { createSignal } from 'solid-js'

export type AdeaSetupChoice = Readonly<{
  install: MachineAdeaInstall
  connect: MachineAdeaConnect
  /** Direct pair: which address the machine listens on. */
  listen?: 'tailscale' | 'lan'
}>

/** The recommended setup: headless Adea Server, connected through Adea Connect. */
export const RECOMMENDED_SETUP: AdeaSetupChoice = { install: 'server', connect: 'account' }

/** The operations the choice runs, in order. Adea Desktop finishes on that machine itself. */
export function adeaSetupPlan(choice: AdeaSetupChoice): readonly MachineAdeaStepName[] {
  if (choice.install === 'desktop') return ['check', 'install']
  return choice.connect === 'account'
    ? ['check', 'install', 'signIn', 'signInFinish', 'service']
    : ['check', 'install', 'service', 'pair']
}

/** The rows the person sees: signing in is one row however many operations it takes. */
export type AdeaSetupRow = 'check' | 'install' | 'signIn' | 'service' | 'pair'

export function adeaSetupRows(choice: AdeaSetupChoice): readonly AdeaSetupRow[] {
  return adeaSetupPlan(choice).filter((step): step is AdeaSetupRow => step !== 'signInFinish')
}

export function adeaSetupRowLabel(row: AdeaSetupRow, choice: AdeaSetupChoice): string {
  switch (row) {
    case 'check':
      return 'Connect over SSH'
    case 'install':
      return choice.install === 'server' ? 'Install Adea Server' : 'Install Adea Desktop'
    case 'signIn':
      return 'Sign in with Adea Connect'
    case 'service':
      return 'Start as a service'
    case 'pair':
      return 'Pair directly'
  }
}

export type AdeaSetupRowState = 'waiting' | 'running' | 'done' | 'failed'

/** The return link the sign-in page shows; anything else is not sent. */
export function isAdeaReturnLink(value: string): boolean {
  return /^adea(?:-dev)?:\/\/auth\/callback\?[!-~]{1,4000}$/.test(value.trim())
}

/** A refusal's own words, or a plain line when it has none. */
export function adeaSetupFailure(failure: unknown): string {
  const error = (failure as { error?: { message?: unknown } } | null)?.error
  if (typeof error?.message === 'string' && error.message.trim()) return error.message
  if (failure instanceof Error && failure.message) return failure.message
  return "Couldn't finish this step."
}

export type AdeaSetupPhase = 'choose' | 'running' | 'signIn' | 'failed' | 'done'

export function createAdeaSetup(input: {
  machine: string
  /** Runs dev.machine.adeaSetup with this body; throws the refusal. */
  run: (body: Record<string, unknown>) => Promise<MachineAdeaStep>
  initial?: AdeaSetupChoice
}) {
  const [choice, setChoice] = createSignal<AdeaSetupChoice>(input.initial ?? RECOMMENDED_SETUP)
  const [phase, setPhase] = createSignal<AdeaSetupPhase>('choose')
  const [next, setNext] = createSignal(0)
  const [failedAt, setFailedAt] = createSignal<number | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  const [authorizeUrl, setAuthorizeUrl] = createSignal<string | undefined>()
  const [notes, setNotes] = createSignal<readonly string[]>([])
  const [platform, setPlatform] = createSignal<Pick<MachineAdeaStep, 'os' | 'arch'>>()
  const [version, setVersion] = createSignal<string | undefined>()

  const plan = () => adeaSetupPlan(choice())
  const bodyFor = (step: MachineAdeaStepName, returnLink?: string): Record<string, unknown> => {
    const chosen = choice()
    return {
      machine: input.machine,
      step,
      ...(step === 'install' ? { install: chosen.install } : {}),
      ...(step === 'service'
        ? {
            connect: chosen.connect,
            ...(chosen.connect === 'direct'
              ? { install: chosen.install, ...(chosen.listen ? { listen: chosen.listen } : {}) }
              : {}),
          }
        : {}),
      ...(returnLink !== undefined ? { returnLink } : {}),
    }
  }

  /** Runs from the step at `from` until the end, a failure, or the wait for the return link. */
  const advance = async (from: number, returnLink?: string) => {
    setPhase('running')
    setError(undefined)
    setFailedAt(undefined)
    const steps = plan()
    for (let index = from; index < steps.length; index += 1) {
      const step = steps[index]!
      setNext(index)
      try {
        const done = await input.run(
          bodyFor(step, step === 'signInFinish' ? returnLink : undefined)
        )
        if (step === 'check' && done.os)
          setPlatform({ os: done.os, ...(done.arch ? { arch: done.arch } : {}) })
        if (done.note) setNotes((current) => [...current, done.note!])
        if (done.version) setVersion(done.version)
        if (step === 'signIn') {
          setAuthorizeUrl(done.authorizeUrl)
          setNext(index + 1)
          setPhase('signIn')
          return
        }
      } catch (failure) {
        // The sign-in attempt is used up by a failed finish: Retry starts the sign-in again.
        setFailedAt(step === 'signInFinish' ? index - 1 : index)
        setError(adeaSetupFailure(failure))
        setPhase('failed')
        return
      }
    }
    setNext(steps.length)
    setPhase('done')
  }

  const rowState = (row: AdeaSetupRow): AdeaSetupRowState => {
    const steps = plan()
    const indexes = steps.flatMap((step, index) =>
      step === row || (row === 'signIn' && step === 'signInFinish') ? [index] : []
    )
    const first = indexes[0] ?? 0
    const last = indexes.at(-1) ?? first
    const failed = failedAt()
    if (phase() === 'failed' && failed !== undefined && failed >= first && failed <= last)
      return 'failed'
    if (phase() === 'failed' && failed !== undefined && failed < first) return 'waiting'
    if (next() > last) return 'done'
    if (next() >= first && (phase() === 'running' || phase() === 'signIn')) return 'running'
    return 'waiting'
  }

  return {
    machine: input.machine,
    choice,
    setChoice: (value: AdeaSetupChoice) => {
      if (phase() === 'choose') setChoice(value)
    },
    phase,
    error,
    authorizeUrl,
    notes,
    platform,
    version,
    rows: () => adeaSetupRows(choice()),
    rowState,
    start: () => {
      if (phase() !== 'choose') return Promise.resolve()
      setNotes([])
      return advance(0)
    },
    retry: () => {
      const at = failedAt()
      if (phase() !== 'failed' || at === undefined) return Promise.resolve()
      return advance(at)
    },
    /** Sends the pasted return link; false when it is not one, and nothing was sent. */
    finishSignIn: (link: string): boolean | Promise<void> => {
      if (phase() !== 'signIn' || !isAdeaReturnLink(link)) return false
      return advance(next(), link.trim())
    },
  }
}

export type AdeaSetup = ReturnType<typeof createAdeaSetup>
