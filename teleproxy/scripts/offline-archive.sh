#!/bin/sh
# Builds teleproxy-pilot-offline.tgz with the packages, smoke test and service templates.
set -eu
cd "$(dirname "$0")/.."
test -f dist/src/cli.js || { echo "dist is missing; run pnpm build" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/teleproxy-pilot"
npm pack ./node_modules/ai-protocols --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
npm pack ./node_modules/jose --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
cp scripts/run-smoke.sh "$stage/teleproxy-pilot/"
cp -R launchd systemd "$stage/teleproxy-pilot/"
npm pack --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
tar -czf teleproxy-pilot-offline.tgz -C "$stage" teleproxy-pilot
echo "$(pwd)/teleproxy-pilot-offline.tgz"
