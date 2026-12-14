# Keep a skill bundle on this computer

Use a bundle for skills whose instructions and supporting files should stay off the workspace server. Start with a trusted folder containing a single skill or a set of named skill folders. Each folder needs a matching `SKILL.md`.

```sh
everyplace bundles adopt writing ./download
everyplace bundles adopt writing ./download --approve <digest>
everyplace bundles list
```

Read the file and destination list and inspect the source before repeating the command with the printed digest. A different file, execute bit or destination requires another preview. Everyplace links the private copy into the agent folders. If another tool already owns a destination, the install stops.

For skills already installed, add `--snapshot` to both commands to keep a separate copy without touching any agent folders. Later edits to the original stay there.

Local adoption and snapshots accept `SKILL.md` files marked with `<!-- private -->`; publishing still rejects them. Skills linked to a private bundle are blocked from workspace migration, even if they have no private marker.

The private copy lives under the current Everyplace data directory in `private/bundles`. It stays on disk when you unpair. Treat it as sensitive. The importer refuses links, hidden files and likely credentials. Review your files even when these checks pass. Installed Node dependencies and Python caches stay behind. Everyplace never executes the imported files during installation.
