import { defineSkill } from "vite-hub/skills"
import { releaseFiles, validateSkillBody } from "./skill-files.ts"

export function validateSkillFiles(folder: { name?: string; body: string; files: Record<string, string> }) {
  releaseFiles(folder)
  return defineSkill({ ...folder.files, "SKILL.md": folder.body })
}

export function validateSkillFolder(folder: { name: string; body: string; files: Record<string, string> }) {
  return requireMatchingName(validateSkillFiles(folder), folder.name)
}

export function validatePrivateSkill(name: string, body: string) {
  validateSkillBody(body, { local: true })
  return requireMatchingName(defineSkill({ "SKILL.md": body }), name)
}

function requireMatchingName<T extends { name: string }>(skill: T, name: string) {
  if (skill.name !== name) throw new Error("The folder and SKILL.md must have the same name.")
  return skill
}
