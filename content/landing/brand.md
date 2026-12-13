---
version: alpha
name: Everyplace
description: A quiet, monochrome workspace with crisp type and a branching E.
colors:
  primary: "#171717"
  main-action: "#171717"
  on-main-action: "#ffffff"
  ink: "#0a0a0a"
  body: "#262626"
  muted: "#525252"
  background: "#ffffff"
  surface: "#fafafa"
  line: "#e6e6e6"
typography:
  display:
    fontFamily: Geist
    fontSize: 72px
    fontWeight: 600
    lineHeight: 1.02
    letterSpacing: -0.06em
  h2:
    fontFamily: Geist
    fontSize: 40px
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: -0.04em
  h3:
    fontFamily: Geist
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.3
  lede:
    fontFamily: Geist
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: Geist
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: Geist
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.4
rounded:
  sm: 6px
  md: 8px
  lg: 12px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 48px
  section: 96px
components:
  button-main:
    backgroundColor: "{colors.main-action}"
    textColor: "{colors.on-main-action}"
    rounded: "{rounded.sm}"
    typography: "{typography.label}"
  headline:
    textColor: "{colors.ink}"
    typography: "{typography.display}"
  description:
    textColor: "{colors.muted}"
    typography: "{typography.lede}"
  divider:
    backgroundColor: "{colors.line}"
  card:
    backgroundColor: "{colors.background}"
    textColor: "{colors.body}"
    rounded: "{rounded.lg}"
---

# Everyplace

Rutas is the chosen mark. Review the layout in [the hero study](brand/hero.html). The type scale is proposed for the landing page. [The app theme](../../app/assets/css/main.css) supplies the palette, fonts and controls. The live [sign-in](https://everyplace.dev) and [docs](https://everyplace.dev/docs) use the same Geist families and neutral text. Use the app’s solid button for the main action and keep the white provider buttons on sign-in. The [homepage copy](pages/homepage/prototype.md) and [wireframe](pages/homepage/wireframe.html) define the content and order.

## Overview

People switching agents should recognize their own work at a glance. Lead with the task they recognize, then show what carries over. Keep the page as calm as an open editor. When space runs short, crop the interface until the one useful detail is easy to read.

## Rutas

[The E](brand/rutas.svg) starts as one line and opens into three. Use the same curve in diagrams when a setup branches or several items meet. A line implies a real relationship. In the checkout example, the user saves a checklist from ChatGPT and adds the test command and Linear separately.

- Use the mark alone at 16 px in a tab and 32 px at sign-in. Keep the silhouette intact and the background transparent.
- Pair a 20 px mark with a 14 px wordmark in the sidebar. On the site use 24 px and 18 px respectively. Set Everyplace in Geist 600 with −0.04em tracking, centered vertically with an 8 px gap.
- Leave a quarter of the mark’s width clear on all sides. Use one solid ink, inverted on dark surfaces. Keep the logo still, including during sync.

## Colors

White is the canvas. Surface groups related content. Line separates rows on white. Ink sets headings, body sets instructions and muted sets supporting text. Primary identifies the mark and the main action. Use white for the main action’s label and icon.

For dark surfaces, use the app’s dark theme. Use semantic color only for a real state with a text label or icon. Keep provider names equally prominent in one ink.

## Typography

Set the headline in two lines, breaking after “One setup.” Use h2 for the walkthrough, h3 for each step, lede for the opening paragraph and body for the rest. Use the label style for buttons and row names. Reserve Geist Mono for literal input such as `pnpm test`. Keep commands selectable.

## Layout

Center 1120 px of content with at least 24 px gutters. Give the hero five columns of copy and seven of illustration with a 48 px gap. Space sections 96 px apart. Below 900 px, stack the visual below the action, reduce gutters to 20 px and section spacing to 48 px. Scale the headline down to 44 px. Keep a single reading order on phones.

## Elevation & Depth

Use a 1 px rule between rows. A foreground workspace may cast `0 1px 3px rgb(0 0 0 / 6%)`. Keep the page and step cards flat.

## Shapes

Use 6 px corners on controls, 8 px on icon tiles and 12 px on the workspace. Align each branch with the center of its row. End the shared line at the destination icon.

## Components

Use one solid main action per section. Secondary actions are text links. Give keyboard focus a 2 px outline with 3 px offset and touch targets at least 44 px. Pair simple line icons with labels. Keep static illustrations free of pretend controls.

### Landing page sections

- **Navigation.** Show the Rutas lockup alone, aligned with the headline.
- **Hero.** Set “One setup. Any agent.” beside the Work workspace. Keep “See how it works” directly below the lede. Show the checklist, command and connection together on the way to Claude Code.
- **From ChatGPT to Claude Code.** Use three equal columns with one legible crop per step. Repeat “Checkout review” to connect the conversation, library and terminal. Stack in that order on phones.
- **Closing action.** Use a single rule and “Read the setup guide”. Both actions lead to the docs.

### CSS starter

```css
:root {
  --primary: #171717; --main-action: var(--primary); --on-main-action: #fff;
  --ink: #0a0a0a; --body: #262626; --muted: #525252;
  --background: #fff; --surface: #fafafa; --line: #e6e6e6;
  --sans: Geist, "Geist Variable", system-ui, sans-serif;
  --mono: "Geist Mono", "Geist Mono Variable", monospace;
  --display: 600 clamp(44px, 6vw, 72px)/1.02 var(--sans);
  --h2: 600 40px/1.1 var(--sans); --h3: 600 20px/1.3 var(--sans);
  --lede: 400 18px/1.5 var(--sans); --copy: 400 16px/1.5 var(--sans);
  --label: 500 14px/1.4 var(--sans);
  --radius-sm: 6px; --radius-md: 8px; --radius-lg: 12px;
  --xs: 4px; --sm: 8px; --md: 16px; --lg: 24px; --xl: 48px; --section: 96px;
}
```

## Do's and Don'ts

- Choose a readable detail over a scaled-down dashboard. Show only data the user has chosen to share.
- Avoid decorative gradients, provider logo walls and invented usage counts. Never imply that signing in to Everyplace signs the user in to Linear.

### References

- [Vercel on Landingfolio](https://www.landingfolio.com/inspiration/post/vercel) gives each short statement its own line. Keep that rhythm in plain ink.
- [Lexboost on Landingfolio](https://www.landingfolio.com/inspiration/post/lexboost) pairs left-aligned text with a single cropped product panel. Use that balance with a tighter crop.
- [Notion on Mobbin](https://mobbin.com/sites/sections/500bcd7c-e28b-426a-a011-d34194492cd2) gives a small illustration the other half of the opening. Let the branching lines play that role here.
- [Linear on Mobbin](https://mobbin.com/sites/sections/2754727c-0d9b-426e-8f87-f3bf560afda4) isolates one interface detail per card. Bring that idea to the three steps on white.

### Prompt for any agent

> Design a calm Everyplace page in Geist. Place Rutas beside the name. Use white space, fine neutral dividers and one dark action. Make a single task easy to follow across providers. Draw only the rows that explain it, use Geist Mono for commands and keep the labels readable on a phone.
