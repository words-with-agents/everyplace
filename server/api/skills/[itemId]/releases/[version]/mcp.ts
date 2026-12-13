import { defineHandler, HTTPError } from "h3"
import { defineMcpHandler } from "h3-mcp"
import { db } from "vite-hub/database"
import { skillsMcp } from "vite-hub/skills"
import { requestedRelease } from "../../../../../utils/skill-access"
import { folderSkill } from "../../../../../utils/skill-catalog"

export default defineHandler(async event => {
  const release = await requestedRelease(db, event)
  const skill = skillsMcp([folderSkill(release)])
  return defineMcpHandler({
    name: release.name,
    version: String(release.version),
    resources: (await skill.resources()).map(resource => ({
      ...resource,
      async handler() {
        const [error, result] = await skill.read(resource.uri)
        if (error) throw new HTTPError({ status: 404, message: "Skill file unavailable." })
        return result
      },
    })),
  })(event)
})
