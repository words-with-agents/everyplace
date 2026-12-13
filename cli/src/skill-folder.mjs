import { defineSkill } from "vite-hub/skills"
import { releaseFiles } from "./skill-files.mjs"

export function validateSkillFolder(folder) {
  releaseFiles(folder)
  const skill = defineSkill({ ...folder.files, "SKILL.md": folder.body })
  if (skill.name !== folder.name) throw new Error("The folder and SKILL.md must have the same name.")
  return skill
}
