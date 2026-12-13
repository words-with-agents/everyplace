import { releaseFiles } from "./skill-files.mjs"

export function parseSkillRef(pin) {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)@([1-9]\d*)$/.exec(pin)
  if (!match || match[1].length > 63 || match[2].length > 64 || !Number.isSafeInteger(Number(match[3]))) {
    throw new Error("Use an Everyplace pin like design/review@2.")
  }
  return { organization: match[1], name: match[2], version: Number(match[3]) }
}

export async function readSkill(pin, options = {}) {
  const { organization, name, version } = parseSkillRef(pin)
  const token = "token" in options ? options.token : process.env.EVERYPLACE_SKILL_TOKEN
  if (!token) throw new Error("Set EVERYPLACE_SKILL_TOKEN to a read-only agent token.")
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(`https://everyplace.dev/api/organizations/${organization}/skills/${name}/releases/${version}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`Everyplace could not read ${pin} (HTTP ${response.status}).`)
  const release = await response.json()
  if (release.organization !== organization || release.name !== name || release.version !== version) {
    throw new Error(`Everyplace returned a different revision for ${pin}.`)
  }
  if (!release.files || typeof release.files !== "object" || Array.isArray(release.files)) {
    throw new Error(`Everyplace returned invalid files for ${pin}.`)
  }
  releaseFiles(release)
  return { revision: pin, files: { ...release.files, "SKILL.md": release.body } }
}
