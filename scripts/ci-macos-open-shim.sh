#!/bin/sh
# CI-only interception of the pinned extractor's relative open -n invocation.
umask 077
if [ "${CI:-}" != true ] || [ "${GITHUB_ACTIONS:-}" != true ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ] || [ "$#" -ne 2 ] || [ "$1" != "-n" ] || [ "$2" != "${ADEA_RELEASE_EXPECTED_APP:-}" ] || [ -z "${ADEA_RELEASE_LAUNCH_RECORD:-}" ] || [ -z "${ADEA_RELEASE_LAUNCH_ERROR:-}" ] || [ -e "$ADEA_RELEASE_LAUNCH_RECORD" ]; then
  if [ -n "${ADEA_RELEASE_LAUNCH_ERROR:-}" ]; then printf '%s\n' refused > "$ADEA_RELEASE_LAUNCH_ERROR"; fi
  exit 1
fi
if ! (set -C; printf '%s\n' "$2" > "$ADEA_RELEASE_LAUNCH_RECORD"); then
  printf '%s\n' refused > "$ADEA_RELEASE_LAUNCH_ERROR"
  exit 1
fi
