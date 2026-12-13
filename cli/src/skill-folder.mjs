import { defineSkill } from "vite-hub/skills"
import { releaseFiles } from "./skill-files.mjs"

export function validateSkillFiles(folder) {
  releaseFiles(folder)
  return defineSkill({ ...folder.files, "SKILL.md": folder.body })
}

export function validateSkillFolder(folder) {
  const skill = validateSkillFiles(folder)
  if (skill.name !== folder.name) throw new Error("The folder and SKILL.md must have the same name.")
  return skill
}
