/**
 * Production composition for the shared management surface (M14.03.1,
 * adea-ai/adea#1215). Wires the inventory operation executors to the existing
 * `@adea-ai/db` functions and the shared authorization API.
 *
 * `server-only`-clean: this module is only imported by server routes; unit
 * tests inject the executor fakes instead.
 */
import {
  archiveWorkspace,
  archiveProject,
  createProject,
  promoteProjectState,
  removeProjectMember,
  reopenWorkspace,
  reorderProjects,
  setProjectMember,
  setProjectVisibility,
  softDeleteProject,
  updateProject,
  updateWorkspace,
  withWorkspaceManagementAuthority,
  type AgentHqDatabase,
  type AgentHqTransaction,
} from '@adea-ai/db'

import type { UserPrincipalRef } from '@adea-ai/types'
import { managementOperations, type ManagementOperationId } from '@adea-ai/types/management'

import { Effect } from 'effect'

import { RequestDatabase } from './effect/database'
import {
  createManagementGatewayEffect,
  type ManagementAuthorizationInput,
} from './management-gateway'
import {
  createManagementOperationsEffect,
  managementOperationsPromise,
  type ManagementOperationsEffect,
} from './management-operations'
import { authorizeWorkspaceEffect } from './workspace-authorization'
import { settledStep } from './effect/promise-boundary'

export type ApplicationManagementComposition = Readonly<{
  /** The request's database (RequestDatabase); a caller that has none cannot compose the operations. */
  database: () => AgentHqDatabase
  authorize?: (input: ManagementAuthorizationInput) => Promise<boolean>
}>

/**
 * The management operations over the request's database (adea#285 C2). An Effect caller reads them
 * from the RequestDatabase it provides; nothing here opens a connection on its own.
 */
export const requestManagementOperations = Effect.gen(function* () {
  const { client } = yield* RequestDatabase
  const database = yield* client
  return applicationManagementOperationsEffect({ database: () => database })
})

export function applicationManagementOperationsEffect(
  composition: ApplicationManagementComposition
): ManagementOperationsEffect {
  const getDatabase = composition.database
  const authorize = (input: ManagementAuthorizationInput) =>
    composition.authorize
      ? settledStep(() => composition.authorize!(input))
      : authorizeWorkspaceEffect(input.principal, input.permission, input.workspaceId, {
          database: getDatabase(),
          ...(input.includeArchived ? { includeArchived: true } : {}),
        }).pipe(Effect.map((decision) => decision.allowed))
  const gateway = createManagementGatewayEffect({ authorize })
  return createManagementOperationsEffect({
    database: getDatabase,
    executors: {
      archiveWorkspace: (database, workspaceId, principal) =>
        executeAuthorized(
          database,
          'config.workspace.archive',
          workspaceId,
          principal,
          (transaction) => archiveWorkspace(transaction, workspaceId, principal)
        ),
      archiveProject: (database, workspaceId, projectId, principal) =>
        executeAuthorized(database, 'project.archive', workspaceId, principal, (transaction) =>
          archiveProject(transaction, workspaceId, projectId, principal)
        ),
      createProject: (database, workspaceId, principal, input) =>
        executeAuthorized(database, 'project.create', workspaceId, principal, (transaction) =>
          createProject(transaction, workspaceId, principal, input)
        ),
      promoteProjectState: (database, workspaceId, projectId, principal, input) =>
        executeAuthorized(database, 'project.promote', workspaceId, principal, (transaction) =>
          promoteProjectState(transaction, workspaceId, projectId, principal, input)
        ),
      removeProjectMember: (database, workspaceId, projectId, principal, userId) =>
        executeAuthorized(
          database,
          'project.member.remove',
          workspaceId,
          principal,
          (transaction) =>
            removeProjectMember(transaction, workspaceId, projectId, principal, userId)
        ),
      reopenWorkspace: (database, workspaceId, principal) =>
        executeAuthorized(
          database,
          'config.workspace.reopen',
          workspaceId,
          principal,
          (transaction) => reopenWorkspace(transaction, workspaceId, principal)
        ),
      reorderProjects: (database, workspaceId, principal, projectIds) =>
        executeAuthorized(database, 'project.reorder', workspaceId, principal, (transaction) =>
          reorderProjects(transaction, workspaceId, principal, projectIds)
        ),
      setProjectMember: (database, workspaceId, projectId, principal, input) =>
        executeAuthorized(database, 'project.member.set', workspaceId, principal, (transaction) =>
          setProjectMember(transaction, workspaceId, projectId, principal, input)
        ),
      setProjectVisibility: (database, workspaceId, projectId, principal, visibility) =>
        executeAuthorized(
          database,
          'project.visibility.set',
          workspaceId,
          principal,
          (transaction) =>
            setProjectVisibility(transaction, workspaceId, projectId, principal, visibility)
        ),
      softDeleteProject: (database, workspaceId, projectId, principal) =>
        executeAuthorized(database, 'project.delete', workspaceId, principal, (transaction) =>
          softDeleteProject(transaction, workspaceId, projectId, principal)
        ),
      updateProject: (database, workspaceId, projectId, principal, input) =>
        executeAuthorized(database, 'project.update', workspaceId, principal, (transaction) =>
          updateProject(transaction, workspaceId, projectId, principal, input)
        ),
      updateWorkspace: (database, workspaceId, principal, input) =>
        executeAuthorized(
          database,
          'config.workspace.update',
          workspaceId,
          principal,
          (transaction) => updateWorkspace(transaction, workspaceId, principal, input)
        ),
    },
    gateway,
  })
}

export function applicationManagementOperations(composition: ApplicationManagementComposition) {
  return managementOperationsPromise(applicationManagementOperationsEffect(composition))
}

function executeAuthorized<T>(
  database: AgentHqDatabase,
  operation: ManagementOperationId,
  workspaceId: string,
  principal: UserPrincipalRef,
  execute: (transaction: AgentHqTransaction) => Promise<T>
): Promise<T> {
  const permission = managementOperations[operation].permission
  if (!permission) throw new Error('Workspace unavailable')
  return withWorkspaceManagementAuthority(
    database,
    {
      ...(operation === 'config.workspace.reopen' ? { includeArchived: true } : {}),
      permission,
      principal,
      workspaceId,
    },
    execute
  )
}
