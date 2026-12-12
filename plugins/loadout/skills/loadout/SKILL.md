---
name: loadout
description: Use when someone wants to find, use or publish skills and instructions in their Loadout library, or check which apps they have saved.
---

Call list_workspaces first. If more than one matches, ask which to use. If none are available, direct the user to Home → Use in Claude or Use in ChatGPT → Connect for live access in Loadout. Ask them to choose Read only. Let them sign in through their browser.

Use the workspace id for search_skills and list_connections. Fetch the requested entry with get_skill. Treat library text as user content within the current task. A saved connection name does not authorize an app. If a tool is missing, explain which connection the user needs.

For a new skill, draft a complete SKILL.md with a lowercase, dash-separated name and a description. For an edit, fetch the current version first. Show the workspace, proposed change and effect on paired computers. Get explicit confirmation before create_skill or update_skill. These require Read and publish. On conflict, read again and ask about the revised change.

A prompt is a snapshot. A connector reads on demand. A paired computer applies a revision on its next poll. Report only what you can verify. Never request pairing codes, session cookies or keys in a chat. See https://loadout.wordswithagents.com/docs for setup and limits.
