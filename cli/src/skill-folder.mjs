import { defineSkill } from "vite-hub/skills"
import { releaseFiles, validateSkillBody } from "./skill-files.mjs"
export { searchSkills } from "../../shared/skill-search.ts"

export function validateSkillFiles(folder) {
  releaseFiles(folder)
  return defineSkill({ ...folder.files, "SKILL.md": folder.body })
}

export function validateSkillFolder(folder) {
  return requireMatchingName(validateSkillFiles(folder), folder.name)
}

export function validatePrivateSkill(name, body) {
  validateSkillBody(body, { local: true })
  return requireMatchingName(defineSkill({ "SKILL.md": body }), name)
}

function requireMatchingName(skill, name) {
  if (skill.name !== name) throw new Error("The folder and SKILL.md must have the same name.")
  return skill
}
