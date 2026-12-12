#!/bin/sh
# Check the generated Node image and a second boot with the same SQLite volume.
set -eu
image="loadout-smoke:$$"
volume="loadout-data-$$"
container=""
cleanup() {
  if [ -n "$container" ]; then docker rm -fv "$container" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
  docker image rm "$image" >/dev/null
}
docker build -q -t "$image" .output
docker volume create "$volume" >/dev/null
trap cleanup EXIT
start() {
  container=$(docker run -d --init -e BETTER_AUTH_SECRET -e VITEHUB_PUBLIC_URL -v "$volume:/app/.data" "$image")
  for i in $(seq 1 45); do
    if docker exec "$container" node -e 'fetch("http://127.0.0.1:3000/_vitehub/health").then(async r=>process.exit(r.ok && (await r.json()).ok ? 0 : 1))' 2>/dev/null; then
      return
    fi
    sleep 1
  done
  echo "Loadout did not become healthy" >&2
  exit 1
}
start
docker exec "$container" node -e 'const {DatabaseSync}=require("node:sqlite"); new DatabaseSync(".data/loadout.db").exec("CREATE TABLE smoke (n INTEGER); INSERT INTO smoke VALUES (1)")'
docker rm -fv "$container" >/dev/null
container=""
start
docker exec "$container" node -e 'const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(".data/loadout.db",{readOnly:true}); if(db.prepare("SELECT n FROM smoke").get().n!==1) process.exit(1)'
