# Recovery supervisor

When `everyplace sync --watch` runs on a computer that has T3 (`~/.t3`, or `T3CODE_HOME`), it also watches for dead agent threads and brings them back. It replaces the two older watchdog scripts with one service that keeps a record of what it decided and why.

It starts in **log-only mode**. It decides, records each decision in the local action log (`actions.db` in the CLI data directory) and sends nothing to any thread, until you turn sending on.

## How it decides

It reads T3's database read-only and classifies each death from the structured failure T3 records (`failure.class`, `failure.code`, `failure.resetAt` and the stop request), not from the error text.

| Cause | Meaning |
| --- | --- |
| `quota` | the provider's usage limit |
| `provider_outage` | the provider answered with a server error or could not be reached |
| `memory` | the agent process was killed |
| `restart` | T3 restarted while the run was going |
| `transient` | a stream or transport error that usually passes |
| `stopped`, `other` | stopped by hand, or an error a retry cannot fix |

Threads that are stopped by hand, delegates of another thread, settled, archived, snoozed by hand, waiting for your answer, excluded or dead from an `other` cause are ignored.

Every other dead thread goes through a small hospital:

- **Observation.** First death: one attempt after 90 seconds. A later run that completes discharges it. A second death waits 5 minutes. A third sends it to intensive care.
- **Intensive care.** The thread waits for a condition, and receives nothing until it holds. Then it leaves for observation with one attempt:
  - *Quota with a reset time*: T3 resumes it itself. The supervisor only records it.
  - *Quota without one*: Teleproxy reports an account with capacity, or the reset it knows has passed. The process running `sync --watch` needs `TELEPROXY_POOL_DIR` for this. Without it these threads stay here until you resume them.
  - *Provider outage*: a circuit breaker per provider. Two provider-error deaths within five minutes open it, and every thread of that provider waits without spending attempts. One probe thread is tried with growing waits (3, 6, 12, 24, then every 30 minutes). Once the probe is running or completes, the others leave two at a time.
  - *Memory*: the pressure of `app-t3code.slice` has been low for 10 minutes (free memory where that cgroup does not exist). Threads leave one every two minutes.
  - *Three deaths in a row*: a 30 minute rest.
- **Review.** A thread that dies again after leaving intensive care gets one attempt a day for three days. After that it is listed and left alone. Nobody is notified.

Before sending, the supervisor writes the attempt to the log, reads the thread again and skips it if anything newer happened. A timeout or nonzero exit counts as sent because T3 might have accepted the message. The supervisor retries when the executable could not start. The message is one fixed English line starting `[Everyplace recovery 2/3]`. It names the cause and tells the agent to check what already ran before repeating it.

When Teleproxy also handles quota failures, both services claim the failed run in `$T3CODE_HOME/everyplace-recovery.sqlite` before sending. They use `~/.t3` by default. A claim lasts seven days. The file is separate from T3’s read-only projection database.

## See the ward

```sh
everyplace recovery ward          # threads in observation, intensive care and review, and what each waits for
everyplace recovery ward --json
```

Every decision is also a row in the action log (`revive`, `park`, `discharge`, `give_up`) with the cause and the transition.

## Turn sending on

```sh
everyplace recovery send on       # off to go back, status to read it
```

The setting is saved in `<data>/recovery/settings.json` and the next tick picks it up. Compare a few days of `ward` and log-only decisions with what the watchtower did before you turn it on.

To keep a thread out, put its id on a line in `<data>/recovery/exclude`. Copy the watchtower's `~/.config/t3-watchtower/exclude` there.

If this computer runs more than one `sync --watch`, such as one per profile, turn sending on in only one of them. Each data directory has its own setting and its own record of what it sent.

## Retire the watchtower

Two services must not revive the same thread. Once sending is on:

1. Disable the watchtower's timer (`systemctl --user disable --now t3-watchtower.timer`, or the equivalent on your computer).
2. Copy its exclude list into `<data>/recovery/exclude`.
3. Leave its files in place until you are sure you do not need them.
