/** Published, version-pinned Control Plane operations used by Adea's host. */
import { ControlApiOperations, ControlPlaneClient } from '@adea-ai/sdk'

/** Keep the SDK's typed request parsing at each operation boundary. */
export function callControlPlaneOperation(
  client: ControlPlaneClient,
  path: string,
  body: Record<string, unknown>
): Promise<{
  data: unknown
  requestId: string
  correlation: { traceId: string }
}> {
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
