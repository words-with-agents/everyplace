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

## Restore on another computer

Only transfer files you can copy to your own devices. Pair both computers to the same personal workspace. The receiving computer needs noninteractive SSH access to the account that owns the source copy, with its host key already trusted. SSH must start the correct Everyplace profile on that computer. Use the same CLI version on both computers.

On the source, make the matching `everyplace` executable available on the noninteractive SSH shell's `PATH` or in `$HOME/.local/bin`. Running the CLI through `npx` alone does not put an executable there. Before restoring, check that this prints the source computer ID:

```sh
ssh -o BatchMode=yes user@host 'PATH="$HOME/.local/bin:$PATH" everyplace bundles identity'
```

1. On the receiver, run `everyplace bundles identity` and copy its computer ID.
2. On the source, run `everyplace bundles allow writing <computer-id>`. Copy the printed source and revision together.
3. On the receiver, run `everyplace bundles restore writing user@host <source:revision>`. This approves the named revision for installation into the receiver's agent folders.

The source checks the receiver's short-lived proof with Everyplace. The server sees the computer IDs and revision digest. The bundle name and files travel over SSH. Neither computer gives the other its pairing token. Only an unchanged, approved copy can transfer. An existing installation blocks the restore.

An unavailable source leaves a request for the next sync. In watch mode, retries run in the background without delaying workspace updates. Run `everyplace bundles cancel writing` on the receiver to stop retries. Split large bundles before transferring them. The encoded response must fit in 60 MiB, or roughly 45 MiB of files.

Run `everyplace bundles revoke writing <computer-id>` on the source to stop future transfers. Revocation leaves existing copies on disk. Use SSH only between accounts you trust with the files. A user with full shell access can already read them.
