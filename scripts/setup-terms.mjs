import { fromGlossary } from "glosslint"

const glossary = fromGlossary(new URL("../.agents/glossary.md", import.meta.url))

/** The glossary for setup text (the CLI and the docs), where "MCP server" is the protocol's own name. */
export default { ...glossary, allow: [...glossary.allow, "MCP server", "MCP servers", "custom MCP", "MCPs"] }
