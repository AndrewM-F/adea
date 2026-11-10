// The API client's public surface; the implementation lives in ./client/.
export * from './client/types'
export { ApiClientError, MachineNotConnectedError } from './client/errors'
export { AgentHqApiClient, createApiClient } from './client/client'
