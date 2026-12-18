# Resume T3 threads on another subscription

Enable this only for accounts allowed to receive the same conversation history and tool results. The T3 user must own the threads and have access to the matching Teleproxy pool. Use the same Teleproxy release on both machines. Claude Code threads need the [automatic Claude launcher](README.md) as T3's Claude binary. Route Codex straight to the native pool or its private tunnel so the pool receives the native session ID.

## Set up the T3 host

With the Everyplace CLI, `everyplace teleproxy service install` sets up the pool and this job on Linux and macOS. The steps below install it by hand from the offline archive.

Install the offline archive. Put Node.js 24, `t3` and the installed Teleproxy binaries on the user service's PATH. The unit assumes the archive was installed under `~/.local/share/everyplace/teleproxy/current`. Adjust its PATH if necessary.

Choose one setting in `~/.config/everyplace/t3-recovery.env`. On the primary, use the same absolute directory as the native service.

```sh
TELEPROXY_POOL_DIR=/home/alex/.local/share/everyplace/accounts
```

If Claude has its own pool, name it too.

```sh
TELEPROXY_CLAUDE_POOL_DIR=/home/alex/.local/share/everyplace/accounts-claude
```

On another T3 host, use a noninteractive SSH alias for the primary instead.

```sh
TELEPROXY_T3_SSH=primary
```

For SSH, install this executable as `~/.local/bin/everyplace-recover-codex` on the primary under the pool owner. Adjust the paths there too. Use a dedicated key restricted to this command with forwarding disabled. The helper receives only the native session ID, failure time and model over stdin. This covers Codex only. Claude sessions belong to the profiles on their own computer, so threads there are skipped while `TELEPROXY_T3_SSH` is set.

```sh
#!/bin/sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
exec "$HOME/.local/share/everyplace/teleproxy/current/node_modules/.bin/teleproxy-pilot" recover-codex
```

From the unpacked archive, install the timer on each T3 host where recovery should run.

```sh
mkdir -p ~/.config/systemd/user
cp systemd/everyplace-t3-recovery.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now everyplace-t3-recovery.timer
journalctl --user -u everyplace-t3-recovery.service -n 10
```

For a different T3 data directory set `T3CODE_HOME` in the same environment file. Other schedulers can run `teleproxy-t3-recover` once every 20 seconds with those variables. Each run prints the number of attempted and successful sends. Disable with `systemctl --user disable --now everyplace-t3-recovery.timer`.

## What gets resumed

The command reads T3's v2 SQLite projections in read-only mode. It checks recent top-level failures for a structured usage limit, on Astra for Codex and on any model for Claude. It skips manual snoozes, stops, approvals, newer activity and settled or archived threads. A message queued before the failure stays in the queue. An automatic snooze must match the failed run and its quota reset time.

Before and after preparing the alternative account, the command checks the live thread with `t3 thread show`. It sends one continuation message in the same thread, asking the agent to check ongoing and completed work first. T3 keeps the requested model, reasoning level and context. If a [Claude fallback rule](README.md#choose-claude-fallback-models) applies, the launcher may run the session on the configured alternative model. There is no replay of the failed request. The CLI has no atomic check-and-send operation, so a user message in the final gap can race the send.

Each pass tries up to three sends for failures between ten seconds and fifteen minutes old. The private file `$T3CODE_HOME/everyplace-recovery.sqlite` records each attempt before sending. Even a timeout counts, because T3 might have accepted the send. A second process or a restart cannot repeat it. Another failure on that thread waits until the fifteen-minute hold expires. If the pool cannot confirm a matching failure and available capacity, T3 keeps its original recovery schedule.

For Claude, the pool confirms that the session’s profile is out of quota for the requested model and that another account or Sonnet can take its saved transcript. The check moves nothing. The launcher checks again when the new message starts.

The Everyplace recovery supervisor (`everyplace recovery`) leaves a usage limit with a known reset time alone. After `everyplace recovery send on`, it also resumes limited threads that have no reset time. Both commands claim the same run in `$T3CODE_HOME/everyplace-recovery.sqlite` before sending. The default directory is `~/.t3`. Use the same T3 home for both services. The winner keeps the claim for seven days, including after a timeout or nonzero exit. If the executable could not start, another attempt can claim the run.

T3 hides a limited thread until its reset while `snoozeLimitedThreads` is on. Turn it off to keep stopped threads in view. Leave `autoResumeLimitedThreads` on, because a thread with auto-resume off is never resumed here either.
