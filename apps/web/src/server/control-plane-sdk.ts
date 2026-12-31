/** Published, version-pinned Control Plane operations used by Adea's host. */
import type { ControlPlaneClient } from '@adea-ai/sdk'

/**
 * The installed SDK's index re-exports the whole Control Plane contract catalog and runtime-sdk
 * schemas, and evaluating that catalog is a large share of Worker isolate startup. Load it on the
 * first Control Plane operation instead; the module cache keeps the catalog for every later call.
 */
let controlPlaneSdk: Promise<typeof import('@adea-ai/sdk')> | undefined

export function loadControlPlaneSdk(): Promise<typeof import('@adea-ai/sdk')> {
  return (controlPlaneSdk ??= import('@adea-ai/sdk'))
}

/** Keep the SDK's typed request parsing at each operation boundary. */
export async function callControlPlaneOperation(
  client: ControlPlaneClient,
  path: string,
  body: Record<string, unknown>
): Promise<{
  data: unknown
  requestId: string
  correlation: { traceId: string }
}> {
  const { ControlApiOperations } = await loadControlPlaneSdk()
  switch (path) {
    case ControlApiOperations.listRuntimeConnections.path:
      return client.listRuntimeConnections(
        ControlApiOperations.listRuntimeConnections.requestSchema.parse(body)
      )
    case ControlApiOperations.uploadDeviceSyncObject.path:
      return client.uploadDeviceSyncObject(
        ControlApiOperations.uploadDeviceSyncObject.requestSchema.parse(body)
      )
    case ControlApiOperations.commitDeviceSyncObject.path:
      return client.commitDeviceSyncObject(
        ControlApiOperations.commitDeviceSyncObject.requestSchema.parse(body)
      )
    case ControlApiOperations.downloadDeviceSyncObjects.path:
      return client.downloadDeviceSyncObjects(
        ControlApiOperations.downloadDeviceSyncObjects.requestSchema.parse(body)
      )
    case ControlApiOperations.releaseDeviceSyncObjects.path:
      return client.releaseDeviceSyncObjects(
        ControlApiOperations.releaseDeviceSyncObjects.requestSchema.parse(body)
      )
    case ControlApiOperations.appendDeviceSyncLog.path:
      return client.appendDeviceSyncLog(
        ControlApiOperations.appendDeviceSyncLog.requestSchema.parse(body)
      )
    case ControlApiOperations.readDeviceSyncLog.path:
      return client.readDeviceSyncLog(
        ControlApiOperations.readDeviceSyncLog.requestSchema.parse(body)
      )
    case ControlApiOperations.readDeviceSyncUsage.path:
      return client.readDeviceSyncUsage(
        ControlApiOperations.readDeviceSyncUsage.requestSchema.parse(body)
      )
    case ControlApiOperations.readDeviceSyncCheckpoint.path:
      return client.readDeviceSyncCheckpoint(
        ControlApiOperations.readDeviceSyncCheckpoint.requestSchema.parse(body)
      )
    case ControlApiOperations.registerDeviceSyncCheckpoint.path:
      return client.registerDeviceSyncCheckpoint(
        ControlApiOperations.registerDeviceSyncCheckpoint.requestSchema.parse(body)
      )
    case ControlApiOperations.acknowledgeDeviceSyncLog.path:
      return client.acknowledgeDeviceSyncLog(
        ControlApiOperations.acknowledgeDeviceSyncLog.requestSchema.parse(body)
      )
    default:
      throw new Error('Unsupported Control Plane operation')
  }
}
