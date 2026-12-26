#!/usr/bin/env bash
# Run a command that uses the network until it succeeds, six times at most, so
# that a server's short outage does not fail a long CI run.
#
#   retry.sh <command> [argument...]
#
# RETRY_DELAY is the first wait in seconds (10); each wait is twice the last.
set -uo pipefail
delay=${RETRY_DELAY:-10}
for attempt in 1 2 3 4 5 6; do
	"$@" && exit 0
	status=$?
	[[ $attempt == 6 ]] && break
	echo "retry.sh: attempt $attempt of 6 failed ($status), next in ${delay} s: $1" >&2
	sleep "$delay"
	delay=$((delay * 2))
done
exit "$status"
