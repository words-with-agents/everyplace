export const MAX_BODY: number
export const MAX_FOLDER: number
export function isAttachmentKey(key: string): boolean
export function checkPublishedName(name: string): void
export function pathConflicts(files: ReadonlyMap<string, unknown>): (path: string, parts: readonly string[]) => boolean
export function validateSkillBody(body: string, options?: { local?: boolean }): number
export function releaseFiles(folder: { name?: string; body: string; files: Record<string, string> }): [string, string][]
