# @everyplace/ai-handoff

Move a conversation and Git work between trusted hosts. The package offers
a T3 proposal adapter and a coordinator for hosts that manage their own sessions.

## Existing T3 sessions

Call `proposeT3Handoff(call, { environmentId, projectId, continuationPrompt })`
with an authenticated T3 agent's MCP call function. All options are optional.
The function returns `{ state: "proposed", environmentId }` only after a matching
response from T3. The current agent determines the source thread. T3 asks the
user to approve the move and manages Git, session ownership and resumption.

The Everyplace CLI uses this adapter through the T3 agent bridge. It never
opens a T3 database. Use `everyplace handoff --help` for the supported flags.

## Sessions owned by your host

```js
import { captureGit, handoffs } from "@everyplace/ai-handoff"

const move = handoffs({ authority, authenticate, transport })
const work = { messages, git: captureGit({ cwd, base }) }
const { id } = move.propose({ sessionId, source, target, work })
await move.accept({ sessionId, id, proof }) // after the target user confirms
await move.transfer({ sessionId, id, work, signal })
```

Supply these services from your trusted host. Expose only the approval step
to the authenticated destination. Keep the other methods on the source.

- `authority.read(sessionId)` returns a snapshot, initially
  `{ sessionId, version, owner: source }`. Synchronous
  `compareAndSet(sessionId, version, updated)` atomically persists the new
  record only on a matching version and returns a boolean. Enforce this
  authority in every writer. Freeze edits while capturing and proposing work,
  cancel a proposal before changing work, and fence both hosts when the
  accepted record has a null owner.
- `authenticate(proof, record)` verifies the peer and user decision against
  the exact proposal, including its target and digest. Return
  `{ peer: target, accepted: record.id }` only after explicit acceptance.
  Never trust peer identity supplied by a request body.
- `transport.stage(record, work, signal)` uses an authenticated channel to
  the approved peer, checks SHA-256 of the UTF-8 JSON payload against
  `record.digest`, and durably stages Git and conversation data under the
  proposal id. Return the authenticated `{ peer, id, digest }` receipt.
  Make staging idempotent and `transport.discard(record)` invalidate the
  stage, including late arrivals. Keep staged data private.

Only the host named by the committed owner record may write. The target uses
`receiptId` to resume the staged conversation once. After a process restart,
read the authority and retry a frozen transfer with the same id and payload,
or call `move.cancel({ sessionId, id })` to restore the source. A stage failure
or abort restores the source and requests cleanup. If the authority
record contains `cleanup`, the source can write again. Retry
`move.cancel({ sessionId, id })` with that record's id until cleanup succeeds.
New proposals wait for cleanup. Make discard idempotent because a restart
can repeat it after the destination has already removed the stage.

A competing completion
prevents an old approval, retry or cancellation from changing ownership.

## Git helper

Use trusted local Git repositories and a shared full commit id as `base`.
`captureGit` bundles commits since the base. It refuses untracked files,
unresolved conflicts and, by default, local tracked edits. Stage new files
deliberately and set `includeTracked: true` to include the index and unstaged
changes. Review commits, files and messages for secrets before proposing.

At the target, call `stageGit({ repository, parent }, work.git)` with paths
chosen on that machine. It creates a private detached checkout and returns
`{ cwd, discard }`. The existing repository stays untouched. Call `discard()`
to remove the checkout on rollback. The helper is for ordinary local Git
files up to a combined 50 MiB of data. It does not initialize submodules,
resolve LFS objects, copy ignored files or configure a push remote.

Run `pnpm --filter @everyplace/ai-handoff test` for two-repository fixtures,
interruption, rollback, access and ownership checks. Tests use fake transport.
