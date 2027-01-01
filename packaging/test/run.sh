#!/bin/sh
# run.sh — runs the shell tests of the release scripts. The compose and image tests need a
# built image and run from CI's docker job.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
status=0
for t in "$dir"/*.test.sh; do
  echo "# ${t##*/}"
  sh "$t" || status=1
done
exit $status
