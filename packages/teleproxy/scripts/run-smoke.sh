#!/bin/sh
# Installs the archives offline into a temporary project, runs the synthetic smoke test and deletes everything.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
# Resolve the preview URL from the archive even with an empty npm cache.
cp "$here"/whoacted-*.tgz whoacted.tgz
printf '{"name":"teleproxy-smoke","private":true,"type":"module","overrides":{"whoacted":"file:./whoacted.tgz"}}\n' > package.json
npm_config_cache="$work/.npm" npm install --offline --ignore-scripts --no-audit --no-fund \
  "$here"/jose-*.tgz "$here/ai-protocols-0.0.0.tgz" "$here/everyplace-ai-recovery-0.0.0.tgz" "$here/everyplace-teleproxy-0.0.0.tgz"
test node_modules/.bin/teleproxy-pilot -ef node_modules/@everyplace/teleproxy/bin/teleproxy-pilot.mjs
test "$(TELEPROXY_POOL_DIR="$work/pool" node_modules/.bin/teleproxy-pilot status claude)" = '[]'
test -x node_modules/.bin/teleproxy-t3-recover
cd node_modules/@everyplace/teleproxy
node --test dist/test/*.test.js
