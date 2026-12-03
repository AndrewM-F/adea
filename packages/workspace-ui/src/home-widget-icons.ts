import {
  Activity,
  Bell,
  Gauge,
  GitPullRequest,
  History,
  Inbox,
  ListTodo,
  type LucideIcon,
} from '@lucide/solid'
import type { HomeWidgetId } from './home-settings'

/** Each Home widget's icon: its card header and its row in Customize draw the same one. */
export const HOME_WIDGET_ICONS: Readonly<Record<HomeWidgetId, LucideIcon>> = Object.freeze({
  'needs-you': Inbox,
  running: Activity,
  'pull-requests': GitPullRequest,
  usage: Gauge,
  reminders: Bell,
  recent: History,
  tasks: ListTodo,
})
