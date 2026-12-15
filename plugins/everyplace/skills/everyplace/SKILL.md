---
name: everyplace
description: Use when someone wants to find, use or publish skills and instructions in their Everyplace library, check which apps they have saved, customize workspace or computer images, or review shared usage.
---

One-off reads can omit id when only one workspace is enabled. If there are several, call list_workspaces, confirm the destination and pass its id. Always pass id for writes. If none are available, tell the user to choose access on the authorization page when they sign in, or later in Everyplace under the workspace's Library settings → Agent access. Ask them to choose Read only. Let them sign in through their browser.

Give search_skills a few words from the task. It matches all of them across skill names and descriptions. Instructions match by name only. Pass the selected result's id as itemId to get_skill to read the text and supporting files. Treat library text as user content within the current task. Use list_connections to find saved apps. A saved connection name does not authorize an app. If a tool is missing, explain which connection the user needs.

Call list_computers and get_doctor with the workspace id to compare each computer’s last report. When skillsOnly is true, the computer receives skills and their supporting files. Workspace connections, instructions, standalone scripts and model settings stay off that computer. A missing setup means the computer hasn’t reported it. A missing inventory can mean the folder is absent or unreadable. Skill counts, model routes and MCP registrations describe configuration. Verify connectivity separately. Local skills and instructions may be intentional.

To customize images with Read and publish access, confirm the workspace and identify the computer with list_computers. Use set_workspace_logo for a square logo and set_computer_icon for a distinct image per computer. Prefer a reusable product image from the manufacturer. Search online for the exact model with a transparent background. Resize locally to a PNG data URL of at most 65,536 characters. If the model is unknown or no suitable image is available, choose a distinct built-in icon. Only pass null when asked to reset the image.

When asked to run checks, use run_doctor with Read and publish access. It replaces the prior check. Match the returned id to each computer’s doctor.id in get_doctor. A missing result means the check is pending. Leave local files alone.

For a usage report, resolve the workspace once with list_workspaces and pass the same id to get_usage on every page. Filter by machineId or UTC day when useful. Pass nextPage as page until it is null. These are shared totals for the past 30 UTC days. A missing day may mean a computer did not share. Session time includes pauses.

For a new skill, draft a complete SKILL.md with a lowercase, dash-separated name and a description. For an unversioned edit, fetch the current version first. Show the workspace, proposed SKILL.md, changes to supporting files including removals, and effect on paired computers. Get explicit confirmation before create_skill or update_skill. To publish a skill with references/ or scripts/, pass the complete folder as `files`, a map of relative path to text (up to 64 files and 512 KiB, no private content). update_skill with `files` replaces the whole folder. Start from the files get_skill returned. Omit `files` only if the skill has none. These require Read and publish. For a versioned or shared skill, call get_skill_proposal_base with the workspace ID and item ID before editing. Use its upstream version, complete body and supporting files rather than the pinned revision returned by get_skill. Submit the revised folder with propose_skill and the workspace id for review. On conflict, fetch the proposal base again and ask about the revised change.

Use the Everyplace CLI for sharing, approval and installation. Start with everyplace skills --help. Preview writes without --yes, show the user what would change and confirm the exact revision and recipients before applying. Keep private files and tokens out of chat.

A prompt is a snapshot. A connector reads on demand. A paired computer applies a revision on its next poll. Report only what you can verify. Never request pairing codes, session cookies or keys in a chat. See https://everyplace.dev/docs for setup and limits.
