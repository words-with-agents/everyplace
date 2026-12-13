import { and, eq } from "drizzle-orm"
import { defineSkill, serveSkills } from "vite-hub/skills"
import { HTTPError } from "h3"
import { releaseFiles } from "../../cli/src/skill-files.mjs"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { publicSkills, skillReleases as releases } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"

export function folderSkill(folder: SkillFolder) {
  try {
    releaseFiles(folder)
    const skill = defineSkill({ ...folder.files, "SKILL.md": folder.body })
    if (skill.name !== folder.name) throw new Error("The folder and SKILL.md must have the same name.")
    return skill
  } catch (cause) {
    throw new HTTPError({ status: 400, message: cause instanceof Error ? cause.message : "Invalid skill folder." })
  }
}

export function publicReleases(db: Db, name?: string) {
  return db.select({ release: releases }).from(publicSkills).innerJoin(releases,
    and(eq(releases.itemId, publicSkills.itemId), eq(releases.version, publicSkills.version)))
    .where(name ? eq(publicSkills.name, name) : undefined)
}

export function serveCatalog(db: Db, request: Request) {
  return serveSkills(request, async () => (await publicReleases(db)).map(({ release }) => folderSkill(release)), { cacheControl: "no-store" })
}
