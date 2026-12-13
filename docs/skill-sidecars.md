# Keep skill files on each computer

Everyplace can publish a skill's exact `SKILL.md` together with a requirement for local files. The scripts, references and images stay on each computer. Use the same version of the CLI on every paired computer before importing. Earlier versions cannot enforce that requirement.

## Prepare a skill

For a skill named `notes` with its own scripts, run this on the computer that already has it.

```sh
everyplace migrate --skill notes --with-sidecars --out ~/notes.json
```

Open the file in **Import from Executor**. Check for **Local files required on every computer** before saving. Only the text and a fingerprint of the attachment paths travel to the workspace, not the paths or the files themselves. Migration refuses links and other unsupported attachments.

If you imported an older bundle that only marked the skill as needing local files, [export it with a profile](skill-migration.md#split-skills-between-profiles) and `--with-sidecars`. Open the matching workspace and select the skill marked **Update file list**. This keeps the original item and records its file list fingerprint. The option appears only when the name and text match exactly. If another edit lands before you save, reopen the file to review the current version.

For a Node project, keep `package.json` and the lockfile with the skill. Everyplace skips a real `node_modules` directory beside a regular `package.json`, including in subfolders like `scripts`. Installed dependencies stay on each computer. Sync leaves them in place and unpair keeps them in the workspace backup. Everyplace never installs packages. Links named `node_modules` or `package.json` still block migration.

## Supply files on a paired computer

Use a trusted local directory containing the full `notes/SKILL.md` and its files. The command imports every skill folder in the directory. Use a separate home directory and `EVERYPLACE_HOME` per profile.

```sh
everyplace sync --sidecars-from ~/trusted-skills
```

Everyplace copies regular files into its local `sidecars` directory. It preserves execute bits and removes group and world write access. It never runs those files. Review any skipped links. Existing agent folders and links owned by other tools keep their contents.

Sync checks that the imported attachment list matches and compares the published text with the original byte for byte. A new computer leaves the skill unlinked until both match. On refresh, a mismatch or a local edit leaves the previous installed skill together rather than mixing revisions. Other skills keep syncing.

## Refresh or detach

To take a new version, update the trusted directory, publish the matching text and run the command below. If the attachment paths changed, export a new bundle and replace the old workspace item with the new import. The previous local copy stays in a hidden backup under `sidecars`.

```sh
everyplace sync --sidecars-from ~/trusted-skills --refresh-sidecars
```

If the new version removes a `package.json` next to an installed `node_modules` directory, sync leaves the previous version intact. Move the local `node_modules` out of the installed skill folder before syncing the new version.

To stop using a skill, remove it from the workspace. Sync removes unchanged files it placed. `everyplace unpair` detaches its links and moves the workspace and local files into separate backup folders.
