import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { skillArchive } from "vite-hub/skills"
import { folderSkill } from "../../utils/skill-catalog"
import { linkedSkill } from "../../utils/skill-links"

export default defineHandler(async event => {
  const release = await linkedSkill(db, event.req.headers.get("authorization"), useServerEnv(event).auth.secret.unseal())
  if (event.req.headers.get("accept") !== "application/gzip") return release
  return new Response(await skillArchive(folderSkill(release)), {
    headers: { "content-type": "application/gzip", "content-disposition": `attachment; filename="${release.name}.tar.gz"` },
  })
})
