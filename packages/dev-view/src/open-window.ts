/**
 * What "Open in new window" asks the desktop host to show in a native window of its own
 * (adea#404): a project, or one session of it. The title is the row's name.
 */
export type DevWindowTarget = Readonly<{
  kind: 'project' | 'session'
  projectId: string
  sessionId?: string
  title: string
}>
