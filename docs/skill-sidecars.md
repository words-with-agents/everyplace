# Keep skill files on each computer

Loadout can publish a skill's exact `SKILL.md` together with a requirement for local files. The scripts, references and images stay on each computer. Use the same version of the CLI on every paired computer before importing. Earlier versions cannot enforce that requirement.

## Prepare a skill

For a skill named `notes` with its own scripts, run this on the computer that already has it.

```sh
loadout migrate --skill notes --with-sidecars --out ~/notes.json
```

Open the file in **Import from Executor**. Check for **Local files required on every computer** before saving. Only the text and a marker travel to the workspace. A new computer leaves the skill unlinked until you supply its files.

## Supply files on a paired computer

Use a trusted local directory containing the full `notes/SKILL.md` and its files. The command imports every skill folder in the directory. Use a separate home directory and `LOADOUT_HOME` per profile.

```sh
loadout sync --sidecars-from ~/trusted-skills
```

Loadout copies regular files into its local `sidecars` directory. It preserves execute bits and removes group and world write access. It never runs those files. Review any skipped links. Existing agent folders and links owned by other tools keep their contents.

Sync compares the published text with the original byte for byte. If they differ, the old folder stays in place. If a local file has changed, your edit stays in place. Other skills keep syncing.

## Refresh or detach

To take a new version, update the trusted directory, publish the matching text and run the command below. The previous copy stays in a hidden backup under `sidecars`.

```sh
loadout sync --sidecars-from ~/trusted-skills --refresh-sidecars
```

To stop using a skill, remove it from the workspace. Sync removes unchanged files it placed. `loadout unpair` detaches its links and moves the workspace and local files into separate backup folders.
