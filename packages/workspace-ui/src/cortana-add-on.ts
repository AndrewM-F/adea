import { createEffect, createMemo, createSignal, onSettled, type Accessor } from 'solid-js'

import type { WorkspacePlugin } from './platform'
import { visibleInterval } from './visible-interval'

/**
 * Cortana as an opt-in App Library add-on (ADR 0019). Cortana has no Adea
 * view of its own: it is an add-on the owner installs, which then serves
 * context to the co-located Control Plane on the same machine and accepts
 * memory proposals that Agent HQ approves. Agents never depend on it; every
 * state other than an active add-on is the no-provider baseline.
 */
export const CORTANA_ADD_ON_ENTRY_ID = 'adea.addon.cortana'
export const CORTANA_ADD_ON_CONTRACT_VERSION = 'cortana.addon.v1'

/**
 * Compiled add-on registry. Like the app entry registry in `./app-library`,
 * a catalog record can never add, retarget, or widen an entry: the requested
 * permissions here are exactly what the signed Cortana manifest declares,
 * and a catalog record that asks for anything else fails integrity.
 */
export type TrustedFirstPartyAddOn = Readonly<{
  entryId: string
  label: string
  contractVersion: string
  requestedPermissions: readonly string[]
}>

export const trustedFirstPartyAddOns: Readonly<Record<string, TrustedFirstPartyAddOn>> =
  Object.freeze({
    [CORTANA_ADD_ON_ENTRY_ID]: Object.freeze({
      entryId: CORTANA_ADD_ON_ENTRY_ID,
      label: 'Cortana',
      contractVersion: CORTANA_ADD_ON_CONTRACT_VERSION,
      requestedPermissions: Object.freeze([
        'context-read',
        'memory-propose',
        'memory-write-approved',
        'loopback-service',
        'supervised-process',
        'connector-egress',
      ]),
    }),
  })

/**
 * Adea's trust set for Cortana add-on manifests: the release key ID and its raw 32-byte
 * Ed25519 public key in base64, as published by the Cortana release owner (generated
 * 2026-11-01; the private key lives only in the release owner's keychain).
 */
export const cortanaAddOnTrustedKey: Readonly<{ keyId: string; publicKey: string }> = Object.freeze(
  { keyId: 'cortana-addon-2026', publicKey: 'Wd+mPODqfIrxsHco29Ib1rmR02xKvvMnhmPEOdesHXU=' }
)

/**
 * The cross-product compatibility matrix row for the Cortana add-on: the product and the exact
 * contract versions this Adea build speaks. A manifest that names any other version is refused
 * as `incompatible`; a new contract version needs a new row and a new Adea build.
 */
export const cortanaAddOnCompatibility = Object.freeze({
  product: 'Cortana',
  addOnContractVersion: CORTANA_ADD_ON_CONTRACT_VERSION,
  providerContractVersion: 'cortana.provider.v1',
  contextContractVersion: 'cortana.context.v1',
  memoryProposalContractVersion: 'cortana.memory-proposal.v1',
})

/** What each permission lets the add-on do, for the install consent list. */
export const addOnPermissionCopy: Readonly<Record<string, string>> = Object.freeze({
  'context-read': 'Cortana context for your agents',
  'memory-propose': 'Let agents propose memories for you to approve',
  'memory-write-approved': 'Save memories you approve',
  'loopback-service': 'Run a service reachable only from this machine',
  'supervised-process': 'Start and stop with ADEA',
  'connector-egress': 'Connects to sources like GitHub',
})

export type AddOnActivation =
  | Readonly<{ status: 'activatable'; entryId: string; requestedPermissions: readonly string[] }>
  | Readonly<{
      status: 'activation-unavailable'
      reason:
        | 'catalog-only'
        | 'not-installed'
        | 'untrusted-entry'
        /** Missing digest, or the catalog record asks for other permissions. */
        | 'integrity-failure'
        | 'plan-unverified'
        | 'stale'
    }>

const SHA256_HEX = /^[0-9a-f]{64}$/
const UTF8 = new TextEncoder()

/** Multiset equality without sorting or copying either permission list. */
const samePermissions = (left: readonly string[], right: readonly string[]) => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const value = left[index]!
    if (typeof value !== 'string') return false
    let leftCount = 0
    let rightCount = 0
    for (let offset = 0; offset < left.length; offset += 1) {
      if (left[offset] === value) leftCount += 1
      if (right[offset] === value) rightCount += 1
    }
    if (leftCount !== rightCount) return false
  }
  return true
}

const hasUniqueStrings = (values: readonly string[]) => {
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!
    for (let earlier = 0; earlier < index; earlier += 1) if (values[earlier] === value) return false
  }
  return true
}

/**
 * Activation authority for add-ons, in the same fail-closed order as app
 * entries: catalog-only, installation, trust, integrity, install plan,
 * freshness. The signed manifest itself is verified by the host and by
 * Cortana at install; this decides only what the App Library may offer.
 */
export function resolveAddOnActivation(plugin: WorkspacePlugin): AddOnActivation {
  const surface = plugin.appSurface
  if (!surface?.bundledEntryId) return { status: 'activation-unavailable', reason: 'catalog-only' }
  if (!plugin.installed) return { status: 'activation-unavailable', reason: 'not-installed' }
  const entry = trustedFirstPartyAddOns[surface.bundledEntryId]
  if (!entry) return { status: 'activation-unavailable', reason: 'untrusted-entry' }
  if (
    !surface.digest ||
    !SHA256_HEX.test(surface.digest) ||
    !samePermissions(surface.requestedPermissions, entry.requestedPermissions)
  )
    return { status: 'activation-unavailable', reason: 'integrity-failure' }
  const plan = plugin.installationPlan
  if (
    !plan ||
    plan.planVersion !== 2 ||
    plan.strategy === 'unavailable' ||
    plan.allowedToActivate !== false ||
    plan.approvalRequired !== true
  )
    return { status: 'activation-unavailable', reason: 'plan-unverified' }
  if (!plugin.sourceRevision) return { status: 'activation-unavailable', reason: 'stale' }
  return {
    status: 'activatable',
    entryId: entry.entryId,
    requestedPermissions: entry.requestedPermissions,
  }
}

/** The manifest Cortana's release lane signs (`cortana.addon.v1`), in its field order. */
export type CortanaAddOnManifest = Readonly<{
  contract_version: string
  entry_id: string
  product: string
  version: string
  artifact_digest: string
  provider_contract_version: string
  context_contract_version: string
  memory_proposal_contract_version: string
  requested_permissions: readonly string[]
  transports: readonly string[]
  install_kind: string
  data_location: string
  required: boolean
}>

const MANIFEST_FIELDS = [
  'contract_version',
  'entry_id',
  'product',
  'version',
  'artifact_digest',
  'provider_contract_version',
  'context_contract_version',
  'memory_proposal_contract_version',
  'requested_permissions',
  'transports',
  'install_kind',
  'data_location',
  'required',
] as const satisfies readonly (keyof CortanaAddOnManifest)[]

export type CortanaAddOnVerification =
  | Readonly<{ status: 'verified'; manifest: CortanaAddOnManifest; digest: string }>
  | Readonly<{
      status: 'refused'
      reason:
        | 'manifest-invalid'
        | 'incompatible'
        | 'untrusted-key'
        | 'signature-invalid'
        /** The artifact bytes are not the ones the signed manifest names. */
        | 'integrity-failure'
    }>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  let count = 0
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    count += 1
    if (count > keys.length) return false
  }
  if (count !== keys.length) return false
  for (const key of keys) if (!Object.hasOwn(value, key)) return false
  return true
}

const isStrings = (value: unknown): value is string[] => {
  if (!Array.isArray(value)) return false
  for (let index = 0; index < value.length; index += 1)
    if (typeof value[index] !== 'string') return false
  return true
}

const HEX = '0123456789abcdef'

const hex = (bytes: ArrayBuffer) => {
  const view = new Uint8Array(bytes)
  let text = ''
  for (let index = 0; index < view.length; index += 1) {
    const byte = view[index]!
    text += HEX[byte >> 4]! + HEX[byte & 0x0f]!
  }
  return text
}

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>) =>
  hex(await globalThis.crypto.subtle.digest('SHA-256', bytes))

function base64Bytes(value: string, length: number): Uint8Array<ArrayBuffer> | undefined {
  try {
    const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
    return bytes.length === length && btoa(String.fromCharCode(...bytes)) === value
      ? bytes
      : undefined
  } catch {
    return undefined
  }
}

function parseManifest(value: unknown): CortanaAddOnManifest | undefined {
  if (!isRecord(value) || !exactKeys(value, MANIFEST_FIELDS)) return undefined
  const entry = trustedFirstPartyAddOns[CORTANA_ADD_ON_ENTRY_ID]!
  const valid =
    value.entry_id === CORTANA_ADD_ON_ENTRY_ID &&
    value.product === cortanaAddOnCompatibility.product &&
    typeof value.version === 'string' &&
    value.version.trim() !== '' &&
    value.version.length <= 64 &&
    typeof value.artifact_digest === 'string' &&
    SHA256_HEX.test(value.artifact_digest) &&
    typeof value.contract_version === 'string' &&
    typeof value.provider_contract_version === 'string' &&
    typeof value.context_contract_version === 'string' &&
    typeof value.memory_proposal_contract_version === 'string' &&
    isStrings(value.requested_permissions) &&
    samePermissions(value.requested_permissions, entry.requestedPermissions) &&
    hasUniqueStrings(value.requested_permissions) &&
    isStrings(value.transports) &&
    value.transports.length === 1 &&
    value.transports[0] === 'direct_local' &&
    value.install_kind === 'managed-data-dir' &&
    value.data_location === 'addons/cortana' &&
    value.required === false
  return valid ? (value as CortanaAddOnManifest) : undefined
}

/**
 * The digest Cortana signs: lowercase hex SHA-256 of the manifest as compact JSON in its field
 * order (Cortana's `AddonManifest::digest`).
 */
export function cortanaAddOnManifestDigest(manifest: CortanaAddOnManifest): Promise<string> {
  const ordered: Record<string, unknown> = {}
  for (const field of MANIFEST_FIELDS) ordered[field] = manifest[field]
  return sha256Hex(UTF8.encode(JSON.stringify(ordered)))
}

/**
 * The host's install gate for the Cortana add-on, in Cortana's fail-closed order: structure,
 * compatibility pins, key trust, signature, then the artifact bytes. The signature is base64
 * Ed25519 over the ASCII manifest digest, by the key in `trustedKey`; with no published public
 * key nothing verifies.
 */
export async function verifyCortanaAddOn(
  signed: unknown,
  artifact: Uint8Array<ArrayBuffer>,
  trustedKey: Readonly<{ keyId: string; publicKey: string }> = cortanaAddOnTrustedKey
): Promise<CortanaAddOnVerification> {
  const refused = (reason: Extract<CortanaAddOnVerification, { status: 'refused' }>['reason']) =>
    ({ status: 'refused', reason }) as const
  if (!isRecord(signed) || !exactKeys(signed, ['manifest', 'key_id', 'signature']))
    return refused('manifest-invalid')
  const manifest = parseManifest(signed.manifest)
  if (!manifest || typeof signed.key_id !== 'string' || typeof signed.signature !== 'string')
    return refused('manifest-invalid')
  if (
    manifest.contract_version !== cortanaAddOnCompatibility.addOnContractVersion ||
    manifest.provider_contract_version !== cortanaAddOnCompatibility.providerContractVersion ||
    manifest.context_contract_version !== cortanaAddOnCompatibility.contextContractVersion ||
    manifest.memory_proposal_contract_version !==
      cortanaAddOnCompatibility.memoryProposalContractVersion
  )
    return refused('incompatible')
  const publicKey = base64Bytes(trustedKey.publicKey, 32)
  if (!publicKey || signed.key_id !== trustedKey.keyId) return refused('untrusted-key')
  const signature = base64Bytes(signed.signature, 64)
  if (!signature) return refused('signature-invalid')
  const digest = await cortanaAddOnManifestDigest(manifest)
  let verified: boolean
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, [
      'verify',
    ])
    verified = await globalThis.crypto.subtle.verify('Ed25519', key, signature, UTF8.encode(digest))
  } catch {
    return refused('untrusted-key')
  }
  if (!verified) return refused('signature-invalid')
  if ((await sha256Hex(artifact)) !== manifest.artifact_digest) return refused('integrity-failure')
  return { status: 'verified', manifest, digest }
}

/** Where the add-on stands on this machine, as the desktop host reports it. */
export type CortanaAddOnAvailability =
  | 'not_installed'
  | 'installed'
  | 'active'
  | 'disabled'
  | 'corrupt'

export type CortanaAddOnLibraryState = Readonly<{
  availability: CortanaAddOnAvailability
  /** False until this build trusts a Cortana release key; every release is refused until then. */
  releaseKeyPublished: boolean
  /** The installed release's version; null when nothing readable is installed. */
  version?: string | null
}>

/** A release the owner reviews before installing: its signed manifest's version and permissions. */
export type CortanaAddOnRelease = Readonly<{
  tag: string
  version: string
  requestedPermissions: readonly string[]
}>

/**
 * This workspace's Cortana project on this machine. `projectId` is null until the owner maps it;
 * `suggestedProjectId` is the project a new mapping starts from.
 */
export type CortanaAddOnMapping = Readonly<{
  projectId: string | null
  suggestedProjectId: string
}>

/** The ids Cortana accepts for a project: letters, digits, `.`, `_`, `:` and `-`, up to 200. */
export const CORTANA_PROJECT_ID = /^[A-Za-z0-9._:-]{1,200}$/

/**
 * The App Library's link to the desktop host's add-on lifecycle. Install and update take the
 * release the owner reviewed and the permissions they approved; activate takes the Cortana project the owner
 * mapped this workspace to; uninstall exports Cortana's memory to the
 * folder they picked first, when they picked one.
 */
export type CortanaAddOnLibraryService = Readonly<{
  state(): Promise<CortanaAddOnLibraryState>
  review(): Promise<CortanaAddOnRelease>
  install(release: CortanaAddOnRelease, approvedPermissions: readonly string[]): Promise<void>
  /**
   * Replaces the installed release with the newer one the owner reviewed, in place. Cortana's
   * memory, sources and mappings stay; a release that fails is rolled back to the installed one.
   */
  update(release: CortanaAddOnRelease, approvedPermissions: readonly string[]): Promise<void>
  /**
   * Installs the reviewed release over damaged files. The old ones, memory included, are moved to
   * the folder it answers with, never deleted.
   */
  reinstall(
    release: CortanaAddOnRelease,
    approvedPermissions: readonly string[]
  ): Promise<Readonly<{ keptAt: string }>>
  /** This workspace's mapping on this machine. */
  mapping(): Promise<CortanaAddOnMapping>
  /**
   * Maps this workspace to the Cortana project the owner chose and activates the add-on. The
   * desktop host derives the rest of the binding (scope digest, approving principal) itself.
   */
  activate(projectId: string): Promise<void>
  deactivate(): Promise<void>
  pickExportFolder(): Promise<string | null>
  uninstall(exportFolder: string | null): Promise<Readonly<{ exportedTo: string | null }>>
}>

/** Cortana's provider outcome codes (`cortana.provider.v1`). */
export type CortanaOutcomeCode =
  | 'ok'
  | 'unavailable'
  | 'unauthorized'
  | 'stale'
  | 'degraded'
  | 'insufficient'
  | 'over_budget'
  | 'incompatible'
  | 'cancelled'
  | 'rate_limited'
  | 'timed_out'
  | 'host_offline'
  | 'ambiguous_write'

/**
 * What an agent turn does with a Cortana outcome. The turn always continues:
 * only `ok` and `degraded` contribute context, and a degraded bundle is shown
 * as such. Codes that only the owner can fix are surfaced, never retried in a
 * loop.
 */
export type CortanaContextDisposition = Readonly<{
  continueTurn: true
  useBundle: boolean
  degraded: boolean
  ownerAction: boolean
}>

export function cortanaContextDisposition(
  code: CortanaOutcomeCode | 'not-installed'
): CortanaContextDisposition {
  const ownerAction =
    code === 'unauthorized' ||
    code === 'incompatible' ||
    code === 'stale' ||
    code === 'ambiguous_write'
  return {
    continueTurn: true,
    useBundle: code === 'ok' || code === 'degraded',
    degraded: code === 'degraded',
    ownerAction,
  }
}

/** A proposal as Cortana's `/v1/provider/local/memory-proposals` routes return it. */
export type CortanaProposalState =
  | Readonly<{ state: 'pending_approval' }>
  | Readonly<{ state: 'approved'; approver_ref: string; approval_ref: string }>
  | Readonly<{ state: 'rejected'; approver_ref: string; approval_ref: string }>
  | Readonly<{ state: 'expired' }>
  | Readonly<{ state: 'reconciliation_required'; approver_ref: string; approval_ref: string }>
  | Readonly<{
      state: 'applied'
      approver_ref: string
      approval_ref: string
      memory_id: string
      memory_revision: number
    }>
  | Readonly<{ state: 'write_refused'; approver_ref: string; approval_ref: string }>

export type CortanaMemoryProposal = Readonly<{
  contract_version: string
  proposal_id: string
  mapping_ref: string
  principal_ref: string
  project_ref: string
  idempotency_key: string
  content_type: string
  title: string
  content: string
  provenance: unknown
  acl: readonly string[]
  created_at: string
  expires_at: string
  proposal_digest: string
}>

export type CortanaProposalView = Readonly<{
  record: Readonly<{
    proposal: CortanaMemoryProposal
    state: CortanaProposalState
    updated_at: string
  }>
  effect?: Readonly<{ status: 'pending' | 'applied' | 'rejected' | 'ambiguous' }> | null
}>

export type CortanaProposalDecision = Readonly<{
  proposal_id: string
  proposal_digest: string
  decision: 'approved' | 'rejected'
  approver_ref: string
  approval_ref: string
}>

const PROPOSAL_DIGEST = /^[0-9a-f]{64}$/

/**
 * The decision Agent HQ posts for one proposal. It echoes the exact digest
 * the owner reviewed, so an edited proposal can never ride an old approval.
 */
export function cortanaProposalDecision(
  view: CortanaProposalView,
  decision: 'approved' | 'rejected',
  approverRef: string,
  approvalRef: string
): CortanaProposalDecision {
  const proposal = view.record.proposal
  if (view.record.state.state !== 'pending_approval')
    throw new Error('CORTANA_PROPOSAL_NOT_PENDING')
  if (!PROPOSAL_DIGEST.test(proposal.proposal_digest))
    throw new Error('CORTANA_PROPOSAL_DIGEST_INVALID')
  if (!approverRef || !approvalRef || approverRef === proposal.principal_ref)
    throw new Error('CORTANA_APPROVER_INVALID')
  return {
    proposal_id: proposal.proposal_id,
    proposal_digest: proposal.proposal_digest,
    decision,
    approver_ref: approverRef,
    approval_ref: approvalRef,
  }
}

/** Proposals the owner still has to act on: pending ones and parked writes. */
export function proposalsNeedingOwner(
  views: readonly CortanaProposalView[]
): CortanaProposalView[] {
  return views.filter(
    (view) =>
      view.record.state.state === 'pending_approval' ||
      view.record.state.state === 'reconciliation_required'
  )
}

export function cortanaProposalStatusCopy(state: CortanaProposalState['state']): string {
  switch (state) {
    case 'pending_approval':
      return 'Waiting for your approval'
    case 'approved':
      return 'Approved, saving'
    case 'rejected':
      return 'Not saved: you rejected it'
    case 'expired':
      return 'Not saved: it expired before anyone decided'
    case 'reconciliation_required':
      return "Saving didn't confirm. Check whether it was saved before anything runs again."
    case 'applied':
      return 'Saved to Cortana memory'
    case 'write_refused':
      return 'Not saved: Cortana refused the write'
  }
}

/**
 * The host's link to the Cortana add-on's proposal routes. The desktop host
 * offers it only while the add-on is active, so the review card exists only
 * then. `decide` posts `cortanaProposalDecision` with the owner's refs and
 * applies an approval; `reconcile` asks whether a parked write landed.
 */
export type CortanaMemoryProposalService = Readonly<{
  list(): Promise<readonly CortanaProposalView[]>
  decide(view: CortanaProposalView, decision: 'approved' | 'rejected'): Promise<void>
  reconcile(view: CortanaProposalView): Promise<void>
}>

const PROPOSAL_POLL_MS = 5_000

const isJsonOmitted = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

const jsonArrayItem = (value: unknown): unknown => (isJsonOmitted(value) ? null : value)

/**
 * Proposal views are plain data from the host: equal values mean nothing to redraw. Compare the
 * values directly instead of serializing both lists and allocating their JSON text every poll.
 * JSON's omitted/array-null handling stays as `JSON.stringify` sees it; only non-plain objects
 * with custom serializers fall back to `JSON.stringify`.
 */
function sameJsonValue(leftValue: unknown, rightValue: unknown): boolean {
  const left = typeof leftValue === 'number' && !Number.isFinite(leftValue) ? null : leftValue
  const right = typeof rightValue === 'number' && !Number.isFinite(rightValue) ? null : rightValue
  if (typeof left === 'bigint' || typeof right === 'bigint')
    return JSON.stringify(left) === JSON.stringify(right)
  const leftOmitted = isJsonOmitted(left)
  const rightOmitted = isJsonOmitted(right)
  if (leftOmitted || rightOmitted) return leftOmitted && rightOmitted
  if (left === right) return true
  if (left === null || right === null) return false
  if (typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameJsonValue(jsonArrayItem(left[index]), jsonArrayItem(right[index]))) return false
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftPrototype = Object.getPrototypeOf(leftRecord)
  const rightPrototype = Object.getPrototypeOf(rightRecord)
  if (
    (leftPrototype !== Object.prototype && leftPrototype !== null) ||
    (rightPrototype !== Object.prototype && rightPrototype !== null) ||
    typeof leftRecord.toJSON === 'function' ||
    typeof rightRecord.toJSON === 'function'
  )
    return JSON.stringify(left) === JSON.stringify(right)
  let leftCount = 0
  for (const key in leftRecord) {
    if (!Object.hasOwn(leftRecord, key)) continue
    const value = leftRecord[key]
    if (isJsonOmitted(value)) continue
    leftCount += 1
    if (!Object.hasOwn(rightRecord, key)) return false
    const other = rightRecord[key]
    if (isJsonOmitted(other) || !sameJsonValue(value, other)) return false
  }
  let rightCount = 0
  for (const key in rightRecord) {
    if (!Object.hasOwn(rightRecord, key)) continue
    if (isJsonOmitted(rightRecord[key])) continue
    rightCount += 1
  }
  return leftCount === rightCount
}

type DecidedProposalState = Extract<CortanaProposalState, { approver_ref: string }>

const sameStringList = (left: readonly string[], right: readonly string[]) => {
  if (left === right) return true
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

function sameProposalState(left: CortanaProposalState, right: CortanaProposalState): boolean {
  if (left === right) return true
  if (left.state !== right.state) return false
  if (left.state === 'pending_approval' || left.state === 'expired') return true
  const leftDecided = left as DecidedProposalState
  const rightDecided = right as DecidedProposalState
  if (
    leftDecided.approver_ref !== rightDecided.approver_ref ||
    leftDecided.approval_ref !== rightDecided.approval_ref
  )
    return false
  if (left.state !== 'applied') return true
  const leftApplied = left as Extract<CortanaProposalState, { state: 'applied' }>
  const rightApplied = right as Extract<CortanaProposalState, { state: 'applied' }>
  return (
    leftApplied.memory_id === rightApplied.memory_id &&
    leftApplied.memory_revision === rightApplied.memory_revision
  )
}

function sameProposal(left: CortanaMemoryProposal, right: CortanaMemoryProposal): boolean {
  if (left === right) return true
  return (
    left.contract_version === right.contract_version &&
    left.proposal_id === right.proposal_id &&
    left.mapping_ref === right.mapping_ref &&
    left.principal_ref === right.principal_ref &&
    left.project_ref === right.project_ref &&
    left.idempotency_key === right.idempotency_key &&
    left.content_type === right.content_type &&
    left.title === right.title &&
    left.content === right.content &&
    sameJsonValue(left.provenance, right.provenance) &&
    sameStringList(left.acl, right.acl) &&
    left.created_at === right.created_at &&
    left.expires_at === right.expires_at &&
    left.proposal_digest === right.proposal_digest
  )
}

function sameProposalView(left: CortanaProposalView, right: CortanaProposalView): boolean {
  if (left === right) return true
  const leftRecord = left.record
  const rightRecord = right.record
  if (
    leftRecord !== rightRecord &&
    (!sameProposal(leftRecord.proposal, rightRecord.proposal) ||
      !sameProposalState(leftRecord.state, rightRecord.state) ||
      leftRecord.updated_at !== rightRecord.updated_at)
  )
    return false
  if (left.effect === right.effect) return true
  if (!left.effect || !right.effect) return false
  return left.effect.status === right.effect.status
}

const EMPTY_PROPOSALS: readonly CortanaProposalView[] = []

/**
 * Keep the shown list (and each unchanged proposal) when a poll finds the same values under fresh
 * objects; otherwise use the host's latest order and values, replacing only what changed.
 */
function reconcileProposalViews(
  current: readonly CortanaProposalView[],
  next: readonly CortanaProposalView[]
): readonly CortanaProposalView[] {
  if (current === next) return current
  if (current.length === next.length) {
    let changedAt = -1
    for (let index = 0; index < next.length; index += 1) {
      const before = current[index]!
      const after = next[index]!
      if (sameProposalView(before, after)) continue
      changedAt = index
      break
    }
    if (changedAt < 0) return current
    const result = current.slice(0, changedAt)
    result.push(next[changedAt]!)
    for (let index = changedAt + 1; index < next.length; index += 1) {
      const before = current[index]!
      const after = next[index]!
      result.push(sameProposalView(before, after) ? before : after)
    }
    return result
  }
  if (current.length === 0 || next.length === 0) return next
  const previous = new Map<string, CortanaProposalView>()
  for (const view of current) previous.set(view.record.proposal.proposal_id, view)
  return next.map((after) => {
    const before = previous.get(after.record.proposal.proposal_id)
    return before !== undefined && sameProposalView(before, after) ? before : after
  })
}

/**
 * The add-on's proposals for the Agent view to review; none without a service. The host may offer
 * the service later (the add-on activates) or withdraw it (the add-on stops), so an accessor is
 * read on every poll.
 */
export function useCortanaMemoryProposals(
  service:
    | CortanaMemoryProposalService
    | undefined
    | Accessor<CortanaMemoryProposalService | undefined>
): Readonly<{
  proposals: Accessor<readonly CortanaProposalView[]>
  decide(view: CortanaProposalView, decision: 'approved' | 'rejected'): Promise<void>
  reconcile(view: CortanaProposalView): Promise<void>
}> {
  // A memo: the host hands its services out anew at any change, and an effect runs for an equal
  // value too, which would empty the list until the next read answers.
  const current = createMemo(() => (typeof service === 'function' ? service() : service))
  const [proposals, setProposals] = createSignal<readonly CortanaProposalView[]>(EMPTY_PROPOSALS)
  // Reads can overlap: one that began before the newest applied read, before a decision or for an
  // earlier service is dropped, so it cannot bring back a proposal that is already decided.
  let started = 0
  let applied = 0
  // The effect below hands over the service it tracks; a poll or an action reads it as it is.
  async function refresh(offered: CortanaMemoryProposalService | undefined) {
    if (!offered) {
      setProposals(EMPTY_PROPOSALS)
      return
    }
    const read = ++started
    try {
      const listed = await offered.list()
      if (read <= applied) return
      applied = read
      setProposals((shown) => reconcileProposalViews(shown, listed))
    } catch {
      // A read that fails says nothing about what waits: the last list stays until one answers.
    }
  }
  // A failed action rejects so the card says nothing changed; the list is read again either way.
  async function act(action: (offered: CortanaMemoryProposalService) => Promise<void>) {
    const offered = current()
    if (!offered) throw new Error('CORTANA_ADD_ON_INACTIVE')
    try {
      await action(offered)
    } finally {
      applied = started
      await refresh(current())
    }
  }
  // Read at once, and again whenever the host offers or withdraws the service.
  createEffect(current, (offered) => {
    applied = started
    setProposals(EMPTY_PROPOSALS)
    void refresh(offered)
  })
  onSettled(() => {
    if (typeof service !== 'function' && !service) return
    return visibleInterval(() => void refresh(current()), PROPOSAL_POLL_MS)
  })
  return {
    proposals,
    decide: (view, decision) => act((offered) => offered.decide(view, decision)),
    reconcile: (view) => act((offered) => offered.reconcile(view)),
  }
}
