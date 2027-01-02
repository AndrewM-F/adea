import {
  MAX_SCENE_ENTITIES,
  MAX_SCENE_ENTITIES_PER_MESSAGE,
  MAX_SCENE_MESSAGE_BYTES,
  SIM_BRIDGE_CHANNEL,
  SIM_BRIDGE_VERSION,
  SIM_SCENE_ANIMATIONS,
  SIM_SCENE_KINDS,
  SIM_SCENE_STATUSES,
  SIM_SCENE_TONES,
  SIM_SCENE_VERSION,
  parseHostSceneMessage,
  type SimHostSceneMessage,
  type SimMessageEventLike,
  type SimSceneEntity,
  type SimSceneParseFailure,
} from '@adea-ai/spatial/sim-bridge'

/**
 * Fast path for the frame's hot scene channel. It accepts and refuses exactly what
 * `parseHostSceneMessage` validates, with the same reasons and field precedence, but avoids the
 * per-record descriptor maps, linear enum/key scans and per-message UTF-8 allocations on the
 * common plain-data path. Anything with unusual object properties falls back to the canonical
 * package validator so the security contract stays owned by the bridge contract.
 */

type SceneParseResult =
  | Readonly<{ ok: true; message: SimHostSceneMessage }>
  | Readonly<{ ok: false; reason: SimSceneParseFailure }>

type Shape = Readonly<{
  required: ReadonlySet<string>
  optional: ReadonlySet<string>
  limit: number
}>

const shape = (required: readonly string[], optional: readonly string[] = []): Shape => {
  const requiredKeys = new Set(required)
  const optionalKeys = new Set(optional)
  return {
    required: requiredKeys,
    optional: optionalKeys,
    limit: requiredKeys.size + optionalKeys.size,
  }
}

const ROOT_SHAPE = shape(['channel', 'version', 'bridgeId', 'type', 'payload'])
const SNAPSHOT_SHAPE = shape([
  'sceneVersion',
  'workspaceId',
  'revision',
  'part',
  'parts',
  'entities',
])
const DIFF_SHAPE = shape([
  'sceneVersion',
  'workspaceId',
  'baseRevision',
  'revision',
  'upserts',
  'removes',
])
const ENTITY_SHAPE = shape(
  ['id', 'kind', 'label', 'status', 'animation', 'tone'],
  ['parentId', 'rect', 'at', 'role', 'characterRef', 'fallback', 'from', 'to', 'lead']
)
const RECT_SHAPE = shape(['x', 'y', 'width', 'height'])
const AT_SHAPE = shape(['x', 'y'])

const SCENE_KINDS: ReadonlySet<string> = new Set(SIM_SCENE_KINDS)
const SCENE_STATUSES: ReadonlySet<string> = new Set(SIM_SCENE_STATUSES)
const SCENE_ANIMATIONS: ReadonlySet<string> = new Set(SIM_SCENE_ANIMATIONS)
const SCENE_TONES: ReadonlySet<string> = new Set(SIM_SCENE_TONES)

const ID = /^[a-z_]+:[A-Za-z0-9_.:-]{1,160}$/
const REF = /^[\x21-\x7e]{1,512}$/
const LABEL_MAX = 200
const COORD_MAX = 1e6

const encoder = new TextEncoder()
// One reusable probe: only the byte budget is needed, so the message is never encoded into a
// fresh per-message array (and oversized messages stop at the budget instead of being copied).
const sizeProbe = new Uint8Array(MAX_SCENE_MESSAGE_BYTES + 1)

const fail = (reason: SimSceneParseFailure): SceneParseResult => ({ ok: false, reason })

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.getOwnPropertySymbols(value).length === 0
  )
}

function strictRecord(value: unknown, spec: Shape): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null
  const names = Object.getOwnPropertyNames(value)
  if (names.length > spec.limit) return null
  let requiredFound = 0
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!
    const required = spec.required.has(name)
    if (!required && !spec.optional.has(name)) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, name)
    // Refuse accessors outright so validation never runs sender-controlled getters.
    if (!descriptor || !('value' in descriptor)) return null
    if (required) requiredFound++
  }
  return requiredFound === spec.required.size ? value : null
}

const bounded = (value: unknown, pattern: RegExp): string | null =>
  typeof value === 'string' && pattern.test(value) ? value : null

const isCoord = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= COORD_MAX

const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isId = (value: unknown): boolean => bounded(value, ID) !== null

function readEntity(value: unknown): SimSceneEntity | null {
  const body = strictRecord(value, ENTITY_SHAPE)
  if (!body) return null
  const kind = body.kind
  if (typeof kind !== 'string' || !SCENE_KINDS.has(kind)) return null
  const status = body.status
  if (typeof status !== 'string' || !SCENE_STATUSES.has(status)) return null
  const animation = body.animation
  if (typeof animation !== 'string' || !SCENE_ANIMATIONS.has(animation)) return null
  const tone = body.tone
  if (typeof tone !== 'string' || !SCENE_TONES.has(tone)) return null
  if (!isId(body.id)) return null
  const label = body.label
  if (typeof label !== 'string' || label.length > LABEL_MAX) return null
  if ('parentId' in body && !isId(body.parentId)) return null
  if ('rect' in body) {
    const rect = strictRecord(body.rect, RECT_SHAPE)
    if (
      !rect ||
      !isCoord(rect.x) ||
      !isCoord(rect.y) ||
      !isCoord(rect.width) ||
      !isCoord(rect.height)
    )
      return null
  }
  if ('at' in body) {
    const at = strictRecord(body.at, AT_SHAPE)
    if (!at || !isCoord(at.x) || !isCoord(at.y)) return null
  }
  if ('role' in body && body.role !== 'lead' && body.role !== 'agent') return null
  if ('characterRef' in body && bounded(body.characterRef, REF) === null) return null
  if ('fallback' in body && typeof body.fallback !== 'boolean') return null
  if ('lead' in body && typeof body.lead !== 'boolean') return null
  if ('from' in body && !isId(body.from)) return null
  if ('to' in body && !isId(body.to)) return null
  if (kind === 'route' && (!('from' in body) || !('to' in body))) return null
  return value as SimSceneEntity
}

function readEntities(value: unknown): SimSceneEntity[] | null {
  if (!Array.isArray(value) || value.length > MAX_SCENE_ENTITIES_PER_MESSAGE) return null
  const entities: SimSceneEntity[] = []
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !('value' in descriptor)) return null
    const entity = readEntity(descriptor.value)
    if (!entity) return null
    entities.push(entity)
  }
  return entities
}

function validRemoves(removes: readonly unknown[]): boolean {
  for (let index = 0; index < removes.length; index++) {
    // Match Array.prototype.every: holes are skipped, present indices must be valid ids.
    if (!(index in removes)) continue
    if (!isId(removes[index])) return false
  }
  return true
}

function withinSceneBudget(data: unknown): 'ok' | 'too_large' | 'invalid' | 'fallback' {
  let json: string | undefined
  try {
    json = JSON.stringify(data)
  } catch {
    return 'invalid'
  }
  if (typeof json !== 'string') return 'fallback'
  // UTF-8 bytes can never be fewer than UTF-16 code units, so this rejects without encoding.
  if (json.length > MAX_SCENE_MESSAGE_BYTES) return 'too_large'
  const { read, written } = encoder.encodeInto(json, sizeProbe)
  const bytes = read === json.length ? written : MAX_SCENE_MESSAGE_BYTES + 1
  return bytes > MAX_SCENE_MESSAGE_BYTES ? 'too_large' : 'ok'
}

export function parseFrameSceneMessage(
  event: SimMessageEventLike,
  context: Readonly<{ parentOrigin: string; parentWindow: unknown; bridgeId: string }>
): SceneParseResult {
  if (event.origin !== context.parentOrigin) return fail('origin_refused')
  if (event.source == null || event.source !== context.parentWindow) return fail('source_mismatch')
  const data = strictRecord(event.data, ROOT_SHAPE)
  if (!data || data.channel !== SIM_BRIDGE_CHANNEL) return fail('not_a_scene_message')
  if (data.type !== 'host.scene.snapshot' && data.type !== 'host.scene.diff')
    return fail('not_a_scene_message')
  if (data.version !== SIM_BRIDGE_VERSION) return fail('version_unsupported')
  if (data.bridgeId !== context.bridgeId) return fail('bridge_mismatch')
  const payload = data.payload
  if (!isPlainRecord(payload)) return fail('invalid')
  const budget = withinSceneBudget(data)
  if (budget === 'invalid') return fail('invalid')
  if (budget === 'fallback') return fallback(event, context)
  if (budget === 'too_large') return fail('too_large')
  const version = Object.getOwnPropertyDescriptor(payload, 'sceneVersion')
  if (version && !('value' in version)) return fail('invalid')
  if (version?.value !== SIM_SCENE_VERSION) return fail('version_unsupported')
  if (data.type === 'host.scene.snapshot') {
    const body = strictRecord(payload, SNAPSHOT_SHAPE)
    if (!body) return fail('invalid')
    const entities = readEntities(body.entities)
    const { workspaceId, revision, part, parts } = body
    if (
      !entities ||
      typeof workspaceId !== 'string' ||
      !isRevision(revision) ||
      !Number.isSafeInteger(parts) ||
      !Number.isSafeInteger(part) ||
      (part as number) < 1 ||
      (part as number) > (parts as number) ||
      (parts as number) > MAX_SCENE_ENTITIES
    )
      return fail('invalid')
    return {
      ok: true,
      message: {
        type: 'host.scene.snapshot',
        payload: {
          sceneVersion: SIM_SCENE_VERSION,
          workspaceId,
          revision,
          part: part as number,
          parts: parts as number,
          entities,
        },
      },
    }
  }
  const body = strictRecord(payload, DIFF_SHAPE)
  if (!body) return fail('invalid')
  const upserts = readEntities(body.upserts)
  const { workspaceId, baseRevision, revision, removes } = body
  if (
    !upserts ||
    typeof workspaceId !== 'string' ||
    !isRevision(baseRevision) ||
    !isRevision(revision) ||
    revision <= baseRevision ||
    !Array.isArray(removes) ||
    removes.length > MAX_SCENE_ENTITIES_PER_MESSAGE ||
    !validRemoves(removes)
  )
    return fail('invalid')
  return {
    ok: true,
    message: {
      type: 'host.scene.diff',
      payload: {
        sceneVersion: SIM_SCENE_VERSION,
        workspaceId,
        baseRevision,
        revision,
        upserts,
        removes: removes as string[],
      },
    },
  }
}

// A JSON.stringify that produced something other than a string keeps the package validator's
// exact result instead of guessing.
function fallback(
  event: SimMessageEventLike,
  context: Readonly<{ parentOrigin: string; parentWindow: unknown; bridgeId: string }>
): SceneParseResult {
  return parseHostSceneMessage(event, context)
}
