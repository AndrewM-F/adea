/**
 * The built-in Octy lead profile the device Pi host publishes on every start.
 *
 * The hosted Control Plane catalog does not hold this profile: the user's own
 * machine does, and it maps exactly this profile id and version (at whatever
 * per-Agent `profileRevision` Adea pins). It is therefore always available, and
 * no catalog round trip admits it. Any other pin keeps the hosted resolution.
 */
export const DEVICE_LEAD_PROFILE_PIN = /* @__PURE__ */ Object.freeze({
  profileId: 'prf_01K8Z0CTYEAD0000000000000A',
  // Version 4 grants the lead the Octy machines tool (list machines, run a Dev request on one).
  // Version 3 sends the lead its role instructions and teaches it rich output (tables, charts,
  // alerts). Version 2 held one full-context request of a 1M or 2M context model; version 1 did not.
  profileVersion: 'pfv_01K8Z0CTYEAD0000000000000D',
} as const)

/**
 * Earlier versions of the built-in profile that saved agents may still name. The machine serves
 * the current profile for them, so they stay the device lead; new turns use the current pin.
 */
export const DEVICE_LEAD_PREVIOUS_PROFILE_VERSIONS: readonly string[] =
  /* @__PURE__ */ Object.freeze([
    'pfv_01K8Z0CTYEAD0000000000000A',
    'pfv_01K8Z0CTYEAD0000000000000B',
    'pfv_01K8Z0CTYEAD0000000000000C',
  ])

/**
 * True only for the built-in pin, current or an earlier version of it; never for a prefix, case
 * variant or padded value.
 */
export function isDeviceLeadProfilePin(
  pin: Readonly<{ profileId: string; profileVersion: string }>
): boolean {
  return (
    pin.profileId === DEVICE_LEAD_PROFILE_PIN.profileId &&
    (pin.profileVersion === DEVICE_LEAD_PROFILE_PIN.profileVersion ||
      DEVICE_LEAD_PREVIOUS_PROFILE_VERSIONS.includes(pin.profileVersion))
  )
}

/**
 * A lead turn refused because the lead's pin is not the built-in device pin: the machine cannot run
 * that profile. Refused before any request reaches the machine; never falls back to another profile.
 */
export const LEAD_PROFILE_NOT_ON_DEVICE = 'lead_profile_not_on_device'

/**
 * A lead turn is bound to the machine that prepared it, and a step was sent from another machine
 * (Adea's 409 `LEAD_TURN_MACHINE_MISMATCH`). Nothing was carried to the other machine; the turn can
 * only continue where it started.
 */
export const LEAD_TURN_MACHINE_MISMATCH = 'lead_turn_machine_mismatch'

/**
 * The machine already holds another turn for this prompt message (its 409
 * `RELAY_MESSAGE_INTENT_CONFLICT`): a message has one turn there, so this one was not admitted and
 * nothing new ran.
 */
export const LEAD_TURN_MESSAGE_CONFLICT = 'lead_turn_message_conflict'

/**
 * The machine refused the turn's canonical authority (its `PI_CANONICAL_AUTHORITY_REJECTED`):
 * this profile's machine authority is not valid on the machine, for example a profile restored from
 * a file-level copy, which by design never inherits the device's authority. Nothing ran; the
 * person pairs the machine again or signs in again.
 */
export const LEAD_TURN_MACHINE_AUTHORITY_INVALID = 'lead_turn_machine_authority_invalid'

/** The Pi host's refusal codes that read as `LEAD_TURN_MACHINE_AUTHORITY_INVALID`. */
export const DEVICE_LEAD_AUTHORITY_REFUSAL_CODES: readonly string[] = /* @__PURE__ */ Object.freeze(
  ['PI_CANONICAL_AUTHORITY_REJECTED']
)

/** The Pi host's own refusals for a profile it cannot serve, read as the same state. */
export const DEVICE_LEAD_PROFILE_REFUSAL_CODES: readonly string[] = /* @__PURE__ */ Object.freeze([
  'PI_HOST_PROFILE_NOT_PUBLISHED',
  'PI_PRODUCTION_PROFILE_UNAVAILABLE',
])

/**
 * The Pi host's refusals that say a turn it already started can never be served again: the lead
 * profile it was admitted under is no longer the one the host serves (`PI_PRODUCTION_PRODUCT_CHANGED`,
 * after an upgrade changes the profile), or its stored session was recorded under a runtime, model
 * or tool policy the host will not reopen (`PI_STORED_RUNTIME_IDENTITY_MISMATCH`,
 * `PI_STORED_TOOL_POLICY_MISMATCH`). Read as the error's code or its `details.reasonCode`. A host
 * that maps them to `PI_LEAD_UNAVAILABLE` names none of them: there, a turn prepared under another
 * version of the built-in profile than the host serves reads the same (local-agent/lead-record.ts).
 */
export const DEVICE_LEAD_UNSERVABLE_REFUSAL_CODES: readonly string[] =
  /* @__PURE__ */ Object.freeze([
    'PI_PRODUCTION_PRODUCT_CHANGED',
    'PI_STORED_RUNTIME_IDENTITY_MISMATCH',
    'PI_STORED_TOOL_POLICY_MISMATCH',
  ])
