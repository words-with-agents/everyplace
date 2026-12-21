export const skills: { id: string, tab: string, task: string, when: string, steps: string[], ask: string, reply: { by: number[], title?: string, lines?: string[], text?: string }[] }[] = [
  {
    id: "meetings",
    tab: "Meeting notes",
    task: "Turn rough call notes into a short summary",
    when: "When I paste meeting or call notes",
    steps: ["Put decisions at the top, one line each.", "List each action with a name and a date.", "Flag any missing owner or date at the end."],
    ask: "Call notes: blue cover agreed, launch moved to 14 May, Hannah sends quote Thu, someone needs to book photography.",
    // `by` lists the steps of the card that produced this part of the reply.
    reply: [
      { by: [0], title: "Decisions", lines: ["Use the blue cover.", "Move the launch to 14 May."] },
      { by: [1], title: "Actions", lines: ["Hannah: send the quote by Thursday."] },
      { by: [2], title: "Missing details", lines: ["Book photography: needs an owner and a date."] },
    ],
  },
  {
    id: "newsletter",
    tab: "School newsletter",
    task: "Pull dates and costs out of a long newsletter",
    when: "When I paste a school or club email",
    steps: ["List dates in order with what needs doing.", "Put each payment or form deadline under its own heading.", "Skip the general news and welcome notes."],
    ask: "Year 3 news: lovely week, museum slip due 4 June, non-uniform day 6 June (£1), museum trip 12 June.",
    reply: [
      { by: [0, 2], title: "Dates", lines: ["4 June: return the museum trip permission slip.", "6 June: non-uniform day.", "12 June: Year 3 museum trip."] },
      { by: [1], title: "Payments and forms", lines: ["Permission slip due 4 June.", "£1 for non-uniform day on 6 June."] },
    ],
  },
  {
    id: "follow-up",
    tab: "Polite follow-up",
    task: "Chase an overdue reply without sounding stiff",
    when: "When someone has not answered for a week",
    steps: ["Write three short sentences in British English.", "Ask for one clear date and skip “just checking in”.", "Leave out any apology for following up."],
    ask: "Chase Ben about the leaky kitchen tap quote he promised last Tuesday, need a date before Friday.",
    reply: [
      { by: [0, 2], text: "Hi Ben, I am following up on the quote for the leaky kitchen tap from last Tuesday." },
      { by: [0, 1], text: "Could you confirm a date for sending it before Friday?" },
      { by: [0], text: "That will let me organise the rest of the week. Thanks" },
    ],
  },
]

/** Things on the table in the opening picture. `at` is left, top, width and height in percent of the picture. */
export const objects = [
  { id: "notebook", at: [42.4, 66.5, 5, 17.2], name: "Meeting notes", line: "Put decisions first, then each action with an owner and a date." },
  { id: "recipes", at: [47.4, 68.2, 8.3, 14], name: "Weekly meal plan", line: "Five weeknight dinners from what we have, with the shopping sorted by aisle." },
  { id: "pencils", at: [55.8, 69.6, 5.8, 12.4], name: "Plain English edit", line: "Make this shorter in my own voice, with British spelling." },
  { id: "bell", at: [61.7, 77, 4.4, 7.4], name: "Polite follow-up", line: "When someone has not replied, write three calm sentences asking for a date." },
  { id: "map", at: [50.6, 82.4, 11, 5], name: "Trip planner", line: "Keep each day’s stops within walking distance and leave one afternoon free." },
]

/** Asterisks mark the rules that come back in every message. */
export const repeats = [
  { when: "Monday, at work", text: "Can you summarise these call notes? *Key points at the top, British spelling,* and please *skip the chatty intro.*" },
  { when: "Wednesday, at home", text: "Here is this week’s school newsletter. *Dates and fees at the top, British spelling, no cheerful intro.*" },
  { when: "Friday, another new chat", text: "I need to email the landlord. Once more: *main point at the top, British spelling,* and please *just start the email.*" },
]

export const ways = [
  { name: "Copy into a chat", line: "Paste a skill straight into any conversation, including Copilot. It stays a snapshot, so later edits will not follow it.", best: "For quick tries and Copilot chats", logos: ["copilot.png"] },
  { name: "Connect a chat", line: "Link Claude or ChatGPT to Everyplace once and ask for the latest version. Some plans limit external connectors.", best: "For daily Claude and ChatGPT chats", logos: ["claude.svg", "chatgpt.svg"] },
  { name: "Pair a computer", line: "Claude Code and Codex receive every change by themselves once your machine is paired. Needs Node 22.20 or later.", best: "For Claude Code and Codex on your machine", logos: ["claude.svg", "codex.webp"] },
]

export const questions = [
  ["Do I need to know how to code?", "No. Write a skill in plain English using a guided form, much like jotting notes for a colleague. You can also import a SKILL.md from a file, GitHub, npm or a website."],
  ["What does Everyplace cost?", "Signing up and using Everyplace is free today, with no card needed. We have not published pricing yet, so we make no promise that it stays free forever."],
  ["Which AI apps does it work with?", "Claude and ChatGPT can connect directly, depending on your plan, and you can copy a skill into Copilot or any other chat. Once you pair a computer, Claude Code and Codex pick up changes by themselves."],
  ["Where are my things kept?", "Skills live on Everyplace’s Cloudflare servers. Sign-ins and passwords for connected apps stay on your own computer. We do not sell your data, show ads, or train models on Google data."],
  ["Can my workplace see my personal skills?", "Not unless you share them. An organisation sees only what you share with it, and you choose which profiles each app or computer can read."],
  ["What if I switch AI apps or leave a job?", "Skills are plain text you can copy or move to another AI. Personal is a private profile on your Everyplace account. With a work Google login, you could lose access when you leave, so sign up with a personal login or passkey to keep it."],
  ["Is Everyplace open source?", "It is source available under BSL 1.1, so we do not call it open source. You can read the code and self-host with Docker, and each version becomes Apache 2.0 after four years."],
]
