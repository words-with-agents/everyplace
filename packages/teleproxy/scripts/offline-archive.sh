#!/bin/sh
# Builds teleproxy-pilot-offline.tgz with the packages, smoke test and service templates.
set -eu
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
trap 'rm -rf "$stage" dist/src/built.json' EXIT
mkdir "$stage/teleproxy-pilot"
mkdir -p dist/src
echo "$(git log -1 --format=%ct)000" > dist/src/built.json
pnpm pack --pack-destination "$stage/teleproxy-pilot"
npm pack ./node_modules/ai-protocols --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
npm pack ./node_modules/@everyplace/ai-recovery --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
npm pack ./node_modules/jose --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
npm pack ./node_modules/whoacted --offline --ignore-scripts --silent --pack-destination "$stage/teleproxy-pilot" >/dev/null
cp scripts/run-smoke.sh "$stage/teleproxy-pilot/"
cp -R launchd systemd "$stage/teleproxy-pilot/"
tar -czf teleproxy-pilot-offline.tgz -C "$stage" teleproxy-pilot
echo "$(pwd)/teleproxy-pilot-offline.tgz"
