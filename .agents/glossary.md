# Glossary

Use these names in the Everyplace interface and landing page. Keep exact protocol names in setup instructions and third-party menu labels.

Allow: ChatGPT workspace, ViteHub Workspace, --workspace, /api/workspaces, :workspace

## Connection
What: A saved way for an agent to reach an app such as Notion.
How: Use a puzzle piece for connections. Each app still has its own sign-in.
Avoid:
- MCP server
- custom MCP
Good:
- Add a connection
Bad:
- Add an MCP server

## Connections
What: The place to set up and manage connections.
Avoid:
- MCP servers
- MCPs
Good:
- Manage connections
Bad:
- Manage MCP servers

## Account
What: A person's own details and sign-in: name, email, passkeys and connected accounts.
How: Say account for the person and profile for the set of things they sync. One account can have several profiles.

## Codex home
What: The folder where Codex keeps its settings and sign-in for one setup, which the local gateway reads.
How: Name the owner whenever another product has profiles of its own, such as an Executor profile or a Chrome profile.
Avoid:
- Codex profile

## Profile
What: One person's separate set of skills, connections and computers, such as Personal or Work.
How: A computer pairs with one profile. Keep `workspace` in code, routes and stored fields, where it is a name and not a word people read.
Avoid:
- workspace
- workspaces
Good:
- Create a profile
Bad:
- Create a workspace

## Skill
What: A set of instructions an agent can reuse for a particular task.
How: Use a book for skills. Show what a skill does before discussing its file format.
Avoid:
- skill template
- agent recipe

## Skills
What: The library of reusable skills.
Avoid:
- skill templates
- agent recipes
Good:
- Share skills with your team
Bad:
- Share agent recipes with your team
