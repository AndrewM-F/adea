import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { Activity, Bell, History, House, Inbox, ListTodo } from '@lucide/solid'

import '../services'

const widgets = () => import('./widgets')

/**
 * Home: the day at a glance over a scene, with every app's widgets. Part of the frame (the rail's
 * mark and first chord open it), so it is never listed in the rail or the App Library.
 */
export const homeApp = defineApp({
  id: 'home',
  name: 'Home',
  description: 'Your day at a glance, with widgets from your apps.',
  icon: House,
  surface: 'agent',
  layout: fullWidth,
  system: true,
  main: view(() => import('./home-app-view'), 'HomeAppView'),
  widgets: [
    {
      id: 'needs-you',
      title: 'Needs you',
      icon: Inbox,
      defaultShown: true,
      body: view(widgets, 'NeedsYouWidget'),
    },
    {
      id: 'running',
      title: 'Running now',
      icon: Activity,
      defaultShown: true,
      defaultColumn: 0,
      body: view(widgets, 'RunningWidget'),
    },
    {
      id: 'reminders',
      title: 'Reminders',
      icon: Bell,
      defaultShown: true,
      body: view(widgets, 'RemindersWidget'),
    },
    {
      id: 'recent',
      title: 'Recent sessions',
      icon: History,
      body: view(widgets, 'RecentWidget'),
    },
    {
      id: 'tasks',
      title: 'Tasks',
      icon: ListTodo,
      defaultColumn: 0,
      body: view(widgets, 'TasksWidget'),
    },
  ],
  keywords: ['widgets', 'start', 'today'],
})
