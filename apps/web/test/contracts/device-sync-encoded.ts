// Encoded response contract of the device sync family (adea#286 R1, R2; adea#287 A2).
//
// The client parses every sync answer with the protocol's own zod schemas
// (`packages/api-client/src/device-sync.ts`, `schema.parse(answer)`). This contract runs those same
// schemas over the live body the route returns, and adds a closed top-level key check, because zod
// strips unknown keys by default. The route returns the Control Plane `data` unchanged
// (`apps/web/src/server/control-plane-client.ts`, `envelope.data`).

import {
  SyncAckResponseSchema,
  SyncAppendResponseSchema,
  SyncCheckpointRegisterResponseSchema,
  SyncCheckpointResponseSchema,
  SyncCommitResponseSchema,
  SyncDownloadResponseSchema,
  SyncLogPageSchema,
  SyncReleaseResponseSchema,
  SyncUploadResponseSchema,
  SyncUsageSchema,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

type Parseable = {
  shape: Record<string, unknown>
  safeParse: (value: unknown) => { success: boolean }
}

const ANSWERS = {
  ack: SyncAckResponseSchema,
  append: SyncAppendResponseSchema,
  checkpoint: SyncCheckpointResponseSchema,
  commit: SyncCommitResponseSchema,
  log: SyncLogPageSchema,
  register: SyncCheckpointRegisterResponseSchema,
  release: SyncReleaseResponseSchema,
  download: SyncDownloadResponseSchema,
  upload: SyncUploadResponseSchema,
  usage: SyncUsageSchema,
} as unknown as Record<string, Parseable>

type DeviceSyncAnswer = keyof typeof ANSWERS

export function deviceSyncProblems(answer: DeviceSyncAnswer, body: unknown): string[] {
  const schema = ANSWERS[answer]!
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return [`${answer}: not an object`]
  const problems: string[] = []
  const allowed = Object.keys(schema.shape)
  for (const key of Object.keys(body))
    if (!allowed.includes(key)) problems.push(`${answer}: unexpected key ${key}`)
  if (!schema.safeParse(body).success) problems.push(`${answer}: not the client's ${answer} answer`)
  return problems
}
