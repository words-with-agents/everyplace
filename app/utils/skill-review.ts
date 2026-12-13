import type { SkillFolder, SkillSummary } from "../../shared/skill-releases"

export function skillFiles(folder: SkillFolder) {
  return new Map<string, string>([["SKILL.md", folder.body], ...Object.entries(folder.files)])
}

export function changedFiles(current: SkillFolder, proposed: SkillFolder) {
  const before = skillFiles(current)
  const after = skillFiles(proposed)
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => before.get(path) !== after.get(path))
    .map(path => ({ path, before: before.get(path), after: after.get(path) }))
}

export function availableUpdates(skills: Pick<SkillSummary, "itemId" | "version" | "following" | "latest">[]) {
  return new Map(skills.filter(s => !s.following && s.latest > s.version).map(s => [s.itemId, s.latest]))
}
