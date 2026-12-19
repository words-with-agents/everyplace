## Using Everyplace

This policy covers [Everyplace](https://everyplace.dev), operated by onmax. If you use a self-hosted copy, ask its operator how they handle your data.

Everyplace stores the skills, instructions, scripts and connection settings you save so you can use them across your computers and agents. Paired computers report device and sync information. If you enable usage sharing, they can also send activity and usage summaries.

## Google sign-in

When you choose Google, we use your Google account identifier, name, email address, verification status and profile picture to create or match your account, show your account details and sign you in. We store the account link and authentication tokens. We use session cookies to keep you signed in and may record your IP address and browser for session security.

Signing in does not grant access to Gmail or Calendar.

## Google connections

You can separately authorize Google tools on your computer, and you choose the access when you sign in. The narrowest choice lists Gmail labels, or your calendar list and free/busy times. A read choice also allows an agent to read messages or events. A write choice, which you grant tool by tool, allows an agent to make the changes that tool allows, such as creating an event or sending a message. Some write tools also read messages or events. Everyplace serves these tools through the local gateway, and only for the tools you have granted there.

The local client stores the authorization on your computer and sends requests to Google. Results go to the agent you use and may be sent to its model provider or saved in its history. Choose a provider you trust and check its retention settings. Saving a server address in Everyplace does not upload the local authorization or these results.

We do not sell Google user data, use it for advertising or train general-purpose AI models with it. Our use and transfer of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements.

If you turn on action sharing, a paired computer sends a record of each automatic action Everyplace takes on it, such as a recovery or account switch. We store the kind, cause, outcome, times, a hashed thread or account identifier and the project name if there is one. Prompts, titles, paths and error text stay on your computer. Turning sharing off or removing the computer deletes the stored actions. We stop showing an action after 30 days and delete it when that computer next uploads actions.

## Sharing and security

Organization members can see content you share with their organization. Agents you authorize can read published content in profiles where you enable access. If you grant publishing access, their changes can reach paired computers. Keep secrets out of shared content.

We use HTTPS for the hosted service and check account and profile permissions. Cloudflare hosts the service and its database. We use operational logs and may send page views, visit identifiers and diagnostic events to PostHog to understand usage and investigate errors.

## Retention and deletion

We keep account and profile data while you use the service. Removing access stops future requests but does not erase copies already synced to computers or shared with agents.

Your profile's history of changes and activity is kept while you use the service. Recent months stay in our database, and older months move to compressed storage instead of being deleted. Each profile's history can grow to 25 GB. Past that, we stop recording high-volume events such as sessions and summaries, keep recording configuration changes, and tell you in the app.

Some records have a short, fixed lifetime on our servers:

- Webhook deliveries are deleted after 14 days. Their request bodies are cleared earlier, once a computer reports on the delivery.
- Used or expired pairing codes and expired sign-in sessions are deleted.
- For each computer we keep only its latest report, such as its Teleproxy state and running jobs, and replace it on the next report.

Frequent samples, such as quota readings, stay on your primary computer. When a page shows them, your browser reads them straight from that computer after you pair the browser with `everyplace link`, and we do not store a copy. Files Everyplace writes on your computers delete their own old rows, as listed in the project's `AGENTS.md`.

To revoke Google access, remove the connection in [your Google Account](https://myaccount.google.com/connections). Set up another way to sign in first if Google is your only one. To disconnect an authorized Everyplace agent, open Settings → Sign-in and choose Disconnect. Remove local credentials and copies separately on your computer.

For access, corrections, account deletion or privacy questions, email [hello@everyplace.dev](mailto:hello@everyplace.dev). We verify requests before deleting associated personal data and retain records where required by law. Never send passwords or tokens.

[Terms of service](/terms)
