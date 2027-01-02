/** The one client `everyplace pair` signs in as. The CLI keeps its own copy in cli/src/device-pair.mjs. */
export const DEVICE_CLIENT_ID = "everyplace-cli"

/** The scope `everyplace pair --skills-only` asks for. The CLI keeps its own copy. The approval page reads it back from Better Auth. */
export const SKILLS_ONLY_SCOPE = "skills-only"

/** How long a person has to approve a computer, and how often it may ask. Better Auth reads these as durations. */
export const DEVICE_CODE_TTL = "10m"
export const DEVICE_POLL_INTERVAL = "3s"

/** Where a person approves the computer. Better Auth's `verification_uri_complete` adds `?user_code=`. */
export const DEVICE_PATH = "/device"
