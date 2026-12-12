export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
// Scripts and instructions become file names on every computer: no slashes, no leading dot.
export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MAX_BODY = 256 * 1024
