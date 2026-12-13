import type { skillSource } from "vite-hub/skills"

export function everyplace(pin: string, readToken?: () => string | undefined): ReturnType<typeof skillSource> & { skillName: string }
