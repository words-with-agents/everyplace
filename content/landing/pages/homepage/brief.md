# Everyplace homepage

## Goal

- **For:** People who use Claude or ChatGPT every day, at work and at home, and write no code. Developers come second.
- **Want:** Set up an account, connect apps through MCP and reuse instructions across chats.
- **Main action:** "Set up your account", which opens sign-up at `/dashboard`.
- **Visitors know:** How to chat with an AI. Explain skills and MCP connections with examples of what each lets them do.
- **Lead:** story-led, on one picture that changes.

## Order

1. **Hero.** Explain both uses, show the sign-in options and link to the Markdown setup guide.
2. **Every new chat forgets.** One person repeats the same rules three times in a week.
3. **Write it once.** A card, a question and the reply it shapes, plus how the card reaches a chat.
4. **Separate drawers.** Show shared access for all chats and separate sync choices for each computer.
5. **Setup.** Copy, connect or pair, each with its limit. Show how to start in Personal and connect an app. Then developers and questions.
6. **Closing action.** The desk again.

The words are in [copy.ts](../../../../app/components/landing/copy.ts). The HTML and [Markdown](../../../../server/utils/landing-markdown.ts) share that copy. Keep the first step visible in HTML. Add direct links, permissions, checks and guidance for chats without connectors in Markdown. Serve it at `/index.md`, through `Accept: text/markdown` and from `/llms.txt`.

Take product claims from the [feature inventory](../../features.md) and the look from [brand.md](../../brand.md). No price is published, so say it is free to use today and promise nothing about later.
