export { verificationServers } from "../../packages/ai-plugins/src/index.ts"
export { LANDINGFOLIO_MCP } from "../../shared/connection-url.ts"
export { rankEntries } from "../../shared/command-palette.ts"
export { searchSkills } from "../../shared/skill-search.ts"

export const REVISION = /^[a-f0-9]{64}$/

export function skillsTool(attachments) {
  const description = "List synced skill names, search names and descriptions with query, or read one SKILL.md by name."
  const properties = {
    name: { type: "string" },
    query: { type: "string", minLength: 1, description: "Words to find together. Use without name or file arguments." },
  }
  if (!attachments) return { description, inputSchema: { type: "object", properties, additionalProperties: false } }
  return {
    description: description + " Pass the name, revision and a listed file to read that file as text from the same revision. Files are never run.",
    inputSchema: {
      type: "object",
      properties: {
        ...properties,
        file: { type: "string", description: "A path from the files list of the same skill." },
        revision: { type: "string", pattern: REVISION.source, description: "The revision returned with SKILL.md." },
      },
      additionalProperties: false,
    },
  }
}
