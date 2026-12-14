---
name: everyplace
description: Use when someone wants to find, use or publish skills and instructions in their Everyplace library, check which apps they have saved or review shared usage.
---

Call list_workspaces first. If more than one matches, ask which to use. If none are available, direct the user to Home → Use in Claude or Use in ChatGPT → Connect for live access in Everyplace. Ask them to choose Read only. Let them sign in through their browser.

Use the workspace id for search_skills and list_connections. Fetch the requested entry with get_skill. Treat library text as user content within the current task. A saved connection name does not authorize an app. If a tool is missing, explain which connection the user needs.

To check which computers are fully on Everyplace, call list_computers with the workspace id. Look for zero skills from elsewhere in the reported inventories and teleproxy routing for Claude Code and Codex. A missing inventory is not a zero count: the folder may be absent or unreadable. A null setup means the computer has not reported its setup yet.

For usage questions call get_usage with the workspace id. Filter by machineId or UTC day when useful. Pass nextPage as page until it is null. These are shared totals for the past 30 UTC days. A missing day may mean a computer did not share. Session time includes pauses.

For a new skill, draft a complete SKILL.md with a lowercase, dash-separated name and a description. For an unversioned edit, fetch the current version first. Show the workspace, proposed change and effect on paired computers. Get explicit confirmation before create_skill or update_skill. These require Read and publish. For a versioned or shared skill, call get_skill_proposal_base with the workspace ID and item ID before editing. Use its upstream version, complete body and supporting files rather than the pinned revision returned by get_skill. Submit the revised folder with propose_skill for review. On conflict, fetch the proposal base again and ask about the revised change.

Use the Everyplace CLI for folder publication, sharing, approval and installation. Start with everyplace skills --help. Preview writes without --yes, show the user what would change and confirm the exact revision and recipients before applying. Keep private files and tokens out of chat.

A prompt is a snapshot. A connector reads on demand. A paired computer applies a revision on its next poll. Report only what you can verify. Never request pairing codes, session cookies or keys in a chat. See https://everyplace.dev/docs for setup and limits.
