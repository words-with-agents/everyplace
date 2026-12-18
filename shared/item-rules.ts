import * as v from "valibot"

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
// Scripts and instructions become file names on every computer: no slashes, no leading dot.
export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MAX_BODY = 256 * 1024
// The script each computer reads its Codex and Claude settings profile from.
export const AGENT_SETTINGS = "agent-settings.json"
export const ImportProfile = v.pipe(v.string(), v.minLength(1), v.maxLength(60), v.check(value => value === value.trim()))
