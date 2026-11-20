import './harness.css'
import { render } from '@solidjs/web'
import { WorkspaceSkeleton } from '../../../../packages/workspace-ui/src/workspace-states'
render(
  () => <WorkspaceSkeleton label="Loading messages" />,
  document.querySelector('#harness-root')!
)
