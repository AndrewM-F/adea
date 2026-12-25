import { createFileRoute } from '@tanstack/solid-router'

/** One open task; `TasksPage` draws it from the parent route. */
export const Route = createFileRoute('/_remote/tasks/$workspaceId/$taskId')({})
