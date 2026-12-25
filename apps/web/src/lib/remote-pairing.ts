// Pairing this phone or browser with a workspace's machines (adea#429). The browser makes its own
// key and asks; a person approves it on a machine, comparing the browser's code. What the person
// scans or types here is that workspace's own code, so the browser trusts exactly the workspace on
// the screen in front of them: a different one is refused, never offered for confirmation.
import { ApiClientError } from '@adea-ai/api-client'
import type { MachineRelaySession } from '@adea-ai/workspace-ui/machine-relay'
import { readPhonePairingLink, workspaceCode } from '@adea-ai/types/phone-pairing'

import { accountSettled } from './offline/account'
import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'

export type PairingSession = Pick<
  MachineRelaySession,
  'identity' | 'approval' | 'requestApproval' | 'trustPrimary' | 'workspaceCode'
>

export type PairingState =
  /** Asked; a person has to approve this browser's code on a machine. */
  | Readonly<{ step: 'waiting'; ownCode: string }>
  | Readonly<{ step: 'paired' }>
  /** The workspace that answered is not the one whose code was scanned or typed. */
  | Readonly<{ step: 'wrong_workspace' }>
  /** This browser was removed from the workspace, and has to ask again. */
  | Readonly<{ step: 'removed'; ownCode: string }>

/** The workspaces this account can pair with. */
export async function loadPairingWorkspaces() {
  try {
    const workspaces = await remoteClient().listWorkspaces()
    return workspaces.filter((workspace) => !workspace.deletionPending)
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/** This browser's relay session for one workspace. */
export async function pairingSession(workspaceId: string): Promise<PairingSession> {
  const [{ machineRelaySession }] = await Promise.all([
    import('@adea-ai/workspace-ui/machine-relay'),
    accountSettled(),
  ])
  return machineRelaySession(remoteClient(), workspaceId)
}

/** Sends this browser's key for approval. The label is what the machine names it. */
export async function askToPair(session: PairingSession): Promise<void> {
  await session.requestApproval(deviceLabel())
}

/** Where pairing stands, trusting the workspace once it proves the code the person gave. */
export async function readPairing(session: PairingSession, code: string): Promise<PairingState> {
  const { fingerprint: ownCode } = await session.identity()
  const approval = await session.approval(true)
  switch (approval.state) {
    case 'pending':
      return { step: 'waiting', ownCode }
    case 'revoked':
      return { step: 'removed', ownCode }
    case 'confirm_primary':
      if (approval.primaryFingerprint !== code) return { step: 'wrong_workspace' }
      await session.trustPrimary(approval.keyring)
      return { step: 'paired' }
    case 'approved':
      // Paired before: the code still has to be the one this browser trusts.
      return (await session.workspaceCode()) === code
        ? { step: 'paired' }
        : { step: 'wrong_workspace' }
  }
}

/** What the person scanned, pasted or typed: a pairing link, or a workspace code on its own. */
export function readPairingInput(
  text: string,
  origin: string,
  now = Date.now()
):
  | Readonly<{ state: 'ok'; code: string; workspaceId?: string }>
  | Readonly<{ state: 'expired' | 'invalid' }> {
  const typed = workspaceCode(text)
  if (typed) return { state: 'ok', code: typed }
  const link = readPhonePairingLink(text.trim(), origin, now)
  return link.state === 'ok'
    ? { state: 'ok', code: link.pairing.workspaceCode, workspaceId: link.pairing.workspaceId }
    : link
}

/** A name for this browser that a person recognises, with nothing that identifies the device. */
export function deviceLabel(agent = globalThis.navigator?.userAgent ?? ''): string {
  if (/iPhone/.test(agent)) return 'iPhone'
  if (/iPad/.test(agent)) return 'iPad'
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? 'Android phone' : 'Android tablet'
  return 'Browser'
}
