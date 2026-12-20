#!/bin/sh
# Check the generated Node image and a second boot with the same SQLite volume.
set -eu
image="everyplace-smoke:$$"
volume="everyplace-data-$$"
container=""
cleanup() {
  if [ -n "$container" ]; then docker rm -fv "$container" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
  docker image rm "$image" >/dev/null
}
docker build -q --build-arg VITEHUB_NODE_IMAGE -t "$image" .output
docker volume create "$volume" >/dev/null
trap cleanup EXIT
start() {
  container=$(docker run -d --init -e BETTER_AUTH_SECRET -e VITEHUB_PUBLIC_URL -e VITEHUB_TRUST_PROXY -v "$volume:/app/.data" "$image")
  for i in $(seq 1 45); do
    if docker exec "$container" node -e 'fetch("http://127.0.0.1:3000/_vitehub/health").then(async r=>process.exit(r.ok && (await r.json()).ok ? 0 : 1))' 2>/dev/null; then
      return
    fi
    sleep 1
  done
  echo "Everyplace did not become healthy" >&2
  exit 1
}
start
docker exec "$container" node --input-type=module -e '
  import assert from "node:assert/strict"
  import { once } from "node:events"
  import { get } from "node:http"
  import { json } from "node:stream/consumers"
  const origin = new URL(process.env.VITEHUB_PUBLIC_URL)
  // Node fetch replaces Host with the loopback address. Keep the public host a TLS proxy sends.
  const request = get("http://127.0.0.1:3000/.well-known/oauth-protected-resource/mcp", {
    headers: { Host: origin.host, "X-Forwarded-Proto": "https" },
  })
  const [response] = await once(request, "response")
  assert.equal(response.statusCode, 200)
  assert.match(response.headers["content-type"] ?? "", /^application\/json\b/)
  const metadata = await json(response)
  assert.equal(metadata.resource, `${origin.origin}/mcp`)
  assert.equal(metadata.resource_documentation, `${origin.origin}/docs#connect-an-agent`)
'
docker exec "$container" node -e 'const {DatabaseSync}=require("node:sqlite"); new DatabaseSync(".data/everyplace.db").exec("CREATE TABLE smoke (n INTEGER); INSERT INTO smoke VALUES (1)")'
docker rm -fv "$container" >/dev/null
container=""
start
docker exec "$container" node -e 'const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(".data/everyplace.db",{readOnly:true}); if(db.prepare("SELECT n FROM smoke").get().n!==1) process.exit(1)'
