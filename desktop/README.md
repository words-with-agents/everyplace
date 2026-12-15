# Everyplace Desktop

Click the Everyplace icon in the macOS menu bar or Windows notification area. Expand a provider to see each account’s five-hour and weekly limits, local renewal times, model limits and saved Codex reset tickets. On Windows, hover over the icon for totals.

## Connect a workspace

1. On the primary server, [share Teleproxy reports](../docs/reference.md#teleproxy) with `everyplace teleproxy share --watch`.
2. In the app, select **Open Teleproxy**. If you self-host Everyplace, enter your own HTTPS origin first. Only use an address you trust with this workspace’s key.
3. Sign in through the browser, choose the workspace and open **Teleproxy settings → Read-only API**. Create a key and copy it while it’s visible. If the workspace already has a key, use your saved copy. Revoking a key also disconnects other readers.
4. Paste the read key into the app and select **Connect**. To switch workspaces, open **Settings → Disconnect**, confirm **Disconnect this device** and connect with the other workspace’s key.

The app reads [the workspace summary](../docs/reference.md#read-only-teleproxy-api). Its key can read aliases, limits and activity. It cannot redeem a ticket. Electron encrypts the connection locally using macOS Keychain or Windows DPAPI. Disconnect removes that local copy. To revoke access on a lost computer, revoke the key in Everyplace.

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

The [Desktop workflow](../.github/workflows/desktop.yml) builds test packages for Apple silicon, Intel Macs and Windows x64. These builds have no publisher certificate or notarization. Your operating system may block installation.
