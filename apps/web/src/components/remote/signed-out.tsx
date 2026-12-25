import { EmptyState } from '@adea-ai/ui/components/ui/empty'

/** The session ended while a page was open: the way back in, and to the same page. */
export function SignedOut(props: { detail: string }) {
  return (
    <EmptyState
      announceAs="alert"
      title="Signed out"
      detail={props.detail}
      actionLabel="Sign in"
      action={() => {
        const { pathname, search, hash } = window.location
        window.location.assign(
          `/auth/sign-in?returnTo=${encodeURIComponent(`${pathname}${search}`)}${hash}`
        )
      }}
    />
  )
}
