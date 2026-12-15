# Everyplace Desktop

Click the quota totals in the macOS menu bar or the Everyplace icon in the Windows notification area. Expand a provider to see each account’s five-hour and weekly limits, local renewal times, model limits and saved resets for Codex and Claude. Claude shows the reset type and next expiry when reported. “At least” means some accounts have no reset reading. A missing reading does not count as zero. Each macOS row pairs the Codex, Claude Code or Antigravity logo with its total. When no totals are available, the Everyplace icon opens the panel. A dash means no current reading. Hover over the icon on either platform for named totals.

Hover over a countdown or choose **Show local times** below the accounts to see exact dates and times. Choose **Show countdowns** to switch back.

Upgrade the workspace server and all desktop readers before the reporting CLI. Older versions reject the full report or summary when the CLI includes a Claude reset type.

## Connect a workspace

1. On the primary server, [share Teleproxy reports](../docs/reference.md#teleproxy) with `everyplace teleproxy share --watch`.
2. In the app, select **Open Teleproxy**. If you self-host Everyplace, enter your own HTTPS origin first. Only use an address you trust with this workspace’s key.
3. Sign in through the browser, choose the workspace and open **Teleproxy settings → Read-only API**. Create a key and copy it while it’s visible. If the workspace already has a key, use your saved copy. Revoking a key also disconnects other readers.
4. Paste the read key into the app and select **Connect**. To switch workspaces, open **Settings → Disconnect**, confirm **Disconnect this device** and connect with the other workspace’s key.

The app reads [the workspace summary](../docs/reference.md#read-only-teleproxy-api). Its key can read aliases, limits and activity. It cannot redeem a ticket. Electron encrypts the connection locally using macOS Keychain or Windows DPAPI. Disconnect removes that local copy. To revoke access on a lost computer, revoke the key in Everyplace.

### Use a local collector

If you already collect quotas privately, write the same JSON as the [summary endpoint](../docs/reference.md#read-only-teleproxy-api) to `local-summary.json` in the app’s user data directory (`~/Library/Application Support/@everyplace/desktop` on macOS, `%APPDATA%\@everyplace\desktop` on Windows). Replace it atomically, restrict access to your user and keep credentials out of the report. With no saved workspace, the app reads this file on launch and refreshes it locally. A saved workspace takes precedence.

### Identify accounts and subscriptions

Expand a provider and select the pencil beside an account to give it a name on this device. Press Enter to save or Escape to cancel. Save an empty field to restore the default. Aliases live in the app’s user data directory, separately for the local collector and each server and read key. They stay out of shared reports and notifications.

A local collector can write an optional `account-details.json` alongside `local-summary.json`, with the same file permissions and atomic replacement. Key each entry by the account’s exact report ID. For example, a collector could supply this account.

```json
{
  "0123456789abcdef0123456789abcdef": {
    "email": "alex@example.org",
    "tier": "Pro",
    "renewsOn": "2027-01-10",
    "benefits": ["Cloud storage", "Monthly API credit"]
  }
}
```

All fields are optional. The panel shortens common email addresses such as Gmail and Outlook unless the names collide within a provider. Custom domains stay visible. Hover over the name for the original address and report name.

Use one verified billing date in `YYYY-MM-DD` format. Supply `renewsOn` for automatic renewal, `endsOn` for the last day of access or `changesOn` with `nextTier` for a scheduled switch. Update the file when billing changes. The panel counts calendar days separately from quota resets. Expand **Included** to see plan benefits. These describe what the plan includes and do not track the remaining balance.

## Read the numbers

The weekly total adds account percentages relative to a full Codex Pro or Claude Max 20× account. Two full accounts of the same size show 200% out of 200%. These are capacity estimates. Codex Plus counts as 0.05 of Pro and Pro Max as 2.5 by price. Claude Pro and Team count as 0.05 of Max 20× and Max 5× as 0.25. Antigravity uses the lowest model group per account. Model limits within a weekly quota never add to that quota.

**Partial** means a reading or plan is missing, expired or out of date. The total and capacity include only known contributions. A saved ticket may have no expiry date if the primary could only read the count.

The app checks for new reports every 30 seconds, when opened and after wake. The primary server still publishes a report every five minutes. It notifies you when an account reaches 10% or less, recovers or needs sign-in. Press Escape to hide the panel, ⌘R or Ctrl+R to refresh, or right-click the icon to quit.

## Build and test

Use Node.js 24 and pnpm 11. From this directory in the Everyplace checkout, run:

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm dev
```

`pnpm dev` builds the common Vue interface and starts Electron. `pnpm start` reopens the existing build. On macOS or Windows, run `pnpm run package` for a local build in `release/`.

## Releases

Choose **Teleproxy → Get desktop app** in the dashboard or open the [latest GitHub release](https://github.com/words-with-agents/everyplace/releases/latest). The macOS builds have ad hoc signatures and no notarization. The Windows installer is unsigned. Your operating system may block installation.

To ship a new version, bump the stable version in `cli/package.json`. On main, [CI](../.github/workflows/ci.yml) checks for the corresponding `vX.Y.Z` tag. For a new version it calls the [desktop workflow](../.github/workflows/desktop.yml) with the same commit, then publishes the tested npm archive, both Mac disk images, the Windows installer and SHA256SUMS together on GitHub. Existing tags are left alone. This workflow does not publish to the npm registry.
