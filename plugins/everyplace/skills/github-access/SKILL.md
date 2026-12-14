---
name: github-access
description: Use when the user asks whether a Codex profile's remote GitHub MCP connection can read a repository, before any GitHub work through Everyplace. Checks the signed-in account and one chosen repository read-only.
---

A GitHub CLI read on this computer says nothing about the remote GitHub MCP server in a Codex profile: the CLI has its own sign-in. Check the profile itself with `check.mjs` from this skill's folder. It starts `everyplace gateway` for that profile with two read grants, `get_me` and `search_repositories`, and calls GitHub three times: who is signed in, one search for the chosen repository, and who is signed in again in the same session as the search. It never writes, retries or reads another repository.

## Prepare the profile

The user does this once per profile. Never sign in, create tokens or edit the profile for them.

Choose a unique, stable alias per profile, such as `github-work` or `github-personal`. Replace `<profile-label>` below with a label made of letters, digits, hyphens or underscores. Do not reuse the same alias across profiles: Codex can store OAuth credentials in a shared OS keyring keyed by alias and URL, not by `CODEX_HOME`. If profiles already share the `github` alias, have the user register and sign in under a distinct alias for each profile instead.

Register GitHub's [read-only remote server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md), not the default URL. The check refuses any other URL.

```sh
server="github-<profile-label>"
CODEX_HOME="$profile" codex mcp add "$server" --url https://api.githubcopilot.com/mcp/readonly
```

Then the user signs in with `CODEX_HOME="$profile" codex mcp login "$server"`, or adds `--bearer-token-env-var` with a fine-grained token limited to the repositories they need, with Metadata read and nothing else. Keep the token in the client's environment, never in commands or files.

## Run the check

1. Ask the user for the profile, the registration name, the GitHub login it should be signed in as, and one repository as `owner/name`. Don't guess any of them, and don't take the login from `gh` or git config.
2. Set `$profile` to the profile's absolute path, `$server` to its registered alias, `$login` to the expected login, `$repo` to `owner/name`, and `$skill_dir` to this skill's folder. Use `node` 22.20 or newer and an `everyplace` CLI on `PATH`.

   ```sh
   CODEX_HOME="$profile" node "$skill_dir/check.mjs" "$server" "$login" "$repo"
   ```

3. Exit 0 prints `ok: true` with the login, the repository's exact name, `visibility`, `archived` and `fork`. If GitHub omits `visibility`, it is reported as `null` (unknown); repository access is still confirmed. Exit 1 prints `outcome` and `reason`. Report them and stop at the first failure.

The grants are in the script: `--allow github-work.get_me --allow github-work.search_repositories` for a registration named `github-work`. Do not add tools to it, register a wider gateway, or call GitHub tools directly to get more detail.

## What a failure means

The gateway hides GitHub's own error messages, so the outcomes only go as far as the evidence does.

| `outcome` | What is known | Tell the user |
| --- | --- | --- |
| `registration` | No single enabled registration with that name at the read-only URL. | Register it as above, or name the right one. |
| `auth_missing` | Codex reports no sign-in or token for the registration. | Sign in to that registration in that profile. |
| `connection_unavailable` | Neither tool showed up: the server is not connected, the sign-in was refused when it started, or it offers neither read. | Check `codex mcp list` in that profile and sign in again. |
| `tool_absent` | The server is connected but one of the reads is missing. | GitHub no longer offers it read-only at this URL. Do not switch URLs or tools. |
| `identity_failed` | The login check failed. The cause could be an expired credential, a rate limit or an outage. | Report the uncertainty and stop. |
| `repo_failed` | The gateway identified the repository search as the failed read. GitHub can reject a `repo:` search for a missing or inaccessible repository with HTTP 422. The gateway hides the status, so credential errors, rate limits and outages are also possible. | Check the repository name and whether the credential covers it. Stop without retrying or changing access. |
| `wrong_identity` | Another account is signed in, or the account changed during the check. | Sign in as the expected account. Never continue as the other one. |
| `repo_not_visible` | Signed in as the expected account, but the search found no such repository. It does not exist, the credential cannot read it, or GitHub has not indexed it yet. | Check the name, then the token's repository list or the app's organization access. |
| `withheld` | The gateway found something that looks like a secret in the result. | Report it. Don't read it another way. |
| `gateway_failed` | The gateway did not complete the check and did not identify a failed read. | Check Codex and the selected profile. Do not infer a repository access issue. |
| `grant_widened`, `unexpected_result` | The gateway or GitHub did something the check doesn't expect. | Report it and stop. |

A rate limit can't be told apart from a refused credential through the gateway. Never call it a rate limit without other evidence, and never fall back to `gh`, another profile, another registration or another account to get an answer. A pass in one profile proves nothing about another. A pass proves the account can see the repository's metadata. It doesn't prove what else the credential can read or write.
