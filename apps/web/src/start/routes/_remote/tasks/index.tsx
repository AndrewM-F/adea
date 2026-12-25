import { createFileRoute } from '@tanstack/solid-router'

/** Every task; `TasksPage` draws it from the parent route. */
export const Route = createFileRoute('/_remote/tasks/')({})
