#!/bin/sh
# Builds teleproxy-pilot-offline.tgz with the ai-protocols archive, this package and run-smoke.sh.
set -eu
cd "$(dirname "$0")/.."
test -f vendor/ai-protocols-0.0.0.tgz || { echo "vendor/ai-protocols-0.0.0.tgz is missing; see README" >&2; exit 1; }
test -f dist/src/cli.js || { echo "dist is missing; run pnpm build" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/teleproxy-pilot"
cp vendor/ai-protocols-0.0.0.tgz scripts/run-smoke.sh "$stage/teleproxy-pilot/"
npm pack --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
tar -czf teleproxy-pilot-offline.tgz -C "$stage" teleproxy-pilot
echo "$(pwd)/teleproxy-pilot-offline.tgz"
