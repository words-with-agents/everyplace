import type { Agent } from "whoacted"
export type SkillRole = "read" | "propose" | "publish"
export interface SkillFolder {
  name: string
  body: string
  files: Record<string, string>
}
export interface SkillRelease extends SkillFolder {
  version: number
  digest: string
  createdAt: number
}
export interface SkillSummary {
  itemId: string
  name: string
  version: number
  latest: number
  following: boolean
  role: SkillRole | "owner"
  public: boolean
  publicVersion?: number
}
export interface SkillLibrary {
  skills: SkillSummary[]
  machines: { id: string; name: string }[]
  invitations: { id: string; name: string; role: SkillRole; from: string; version: number }[]
  tokens: { id: string; itemId: string | null; createdAt: number }[]
}
export interface SkillUpdates {
  skills: Pick<SkillSummary, "itemId" | "version" | "following" | "latest">[]
  invitations: number
}
export interface SkillDetails extends SkillSummary {
  link?: { id: string; version: number; token: string }
  grantId?: string
  from?: string
  organizationInstall?: boolean
  release: SkillRelease
  history: { publisher?: string; byline?: string; agent?: Agent; version: number; digest: string; createdAt: number }[]
  grants: { id: string; email: string; role: SkillRole; accepted: boolean }[]
  proposals: (SkillFolder & { id: string; version: number; author: string; byline: string })[]
}
export type SkillAction = import("valibot").InferOutput<typeof import("../server/utils/skill-actions.ts").SkillActionBody>
