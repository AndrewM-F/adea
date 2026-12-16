/*
 * Project actions (adea#396): the client calls. Each binds the worktree at the generation the
 * sidebar listed, so an action never runs in a worktree that moved underneath the dialog.
 */
import type {
  ProjectActionRun,
  ProjectActionSet,
  ProjectActionsOverrides,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_action_approve,
  devOperationMetadataFor_dev_action_cancel,
  devOperationMetadataFor_dev_action_configure,
  devOperationMetadataFor_dev_action_list,
  devOperationMetadataFor_dev_action_run,
  devOperationMetadataFor_dev_action_runs,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { run, type DevNavActionResult, type Execute } from '../sidebar/runtime-actions'

/** The worktree the actions belong to, at the generation it was listed with. */
export type ProjectActionsTarget = Readonly<{ worktreeId: string; generation: number }>

function resource(target: ProjectActionsTarget) {
  return { kind: 'worktree', id: target.worktreeId, generation: target.generation }
}

export function listProjectActions(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget
): Promise<DevNavActionResult<ProjectActionSet>> {
  return run(runtime, devOperationMetadataFor_dev_action_list, {
    scope,
    body: { worktreeId: target.worktreeId },
    resource: resource(target),
  })
}

export function approveProjectActions(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget,
  input: Readonly<{ manifestDigest: string; actionIds: readonly string[]; worktreeSetup: boolean }>
): Promise<DevNavActionResult<ProjectActionSet>> {
  return run(runtime, devOperationMetadataFor_dev_action_approve, {
    scope,
    body: {
      worktreeId: target.worktreeId,
      manifestDigest: input.manifestDigest,
      actionIds: [...input.actionIds],
      ...(input.worktreeSetup ? { worktreeSetup: true } : {}),
    },
    resource: resource(target),
  })
}

export function configureProjectActions(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget,
  overrides: ProjectActionsOverrides
): Promise<DevNavActionResult<ProjectActionSet>> {
  return run(runtime, devOperationMetadataFor_dev_action_configure, {
    scope,
    body: {
      worktreeId: target.worktreeId,
      defaultActionIds: [...overrides.defaultActionIds],
      disabledActionIds: [...overrides.disabledActionIds],
      worktreeSetup: overrides.worktreeSetup,
    },
    resource: resource(target),
  })
}

export function runProjectAction(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget,
  action: Readonly<{ id: string; digest: string }>
): Promise<DevNavActionResult<ProjectActionRun>> {
  return run(runtime, devOperationMetadataFor_dev_action_run, {
    scope,
    body: { worktreeId: target.worktreeId, actionId: action.id, actionDigest: action.digest },
    resource: resource(target),
    idempotencyKey: crypto.randomUUID(),
  })
}

export function cancelProjectActionRun(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget,
  runId: string
): Promise<DevNavActionResult<ProjectActionRun>> {
  return run(runtime, devOperationMetadataFor_dev_action_cancel, {
    scope,
    body: { worktreeId: target.worktreeId, runId },
    resource: resource(target),
  })
}

export function listProjectActionRuns(
  runtime: Execute,
  scope: Scope,
  target: ProjectActionsTarget
): Promise<DevNavActionResult<ProjectActionRun[]>> {
  return run(runtime, devOperationMetadataFor_dev_action_runs, {
    scope,
    body: { worktreeId: target.worktreeId },
    resource: resource(target),
  })
}
