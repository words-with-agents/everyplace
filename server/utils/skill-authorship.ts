import { defineActions, type Agent } from "whoacted"

export interface SkillWriter {
  client?: string
  agent: Agent
}

export const skillActions = defineActions({
  "skill.created": {},
  "skill.updated": {},
  "skill.proposed": {},
  "skill.approved": {},
  "skill.restored": {},
  "skill.published": {},
  "skill.installed": {},
})

export type SkillActionName = keyof typeof skillActions
