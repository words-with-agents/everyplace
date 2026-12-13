import { skillSource } from "vite-hub/skills"
import { parseSkillRef, readSkill } from "./sdk.mjs"

export function everyplace(pin, readToken = () => process.env.EVERYPLACE_SKILL_TOKEN) {
  const { name } = parseSkillRef(pin)
  const source = skillSource({
    name,
    revision: pin,
    load: ({ signal }) => readSkill(pin, { token: readToken(), signal }),
  })
  return { ...source, skillName: name }
}
