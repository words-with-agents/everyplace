---
version: beta
name: Everyplace
description: One table, photographed twice. The things on it are your skills, and only the light changes between Work and Personal.
colors:
  ink: "#13251f"
  soft: "#283a34"
  wall: "#b9beb2"
  surface: "#e8eeeb"
  rust: "#a43e20"
  rust-over: "#8c3218"
  paper: "#fcf7ea"
  paper-ink: "#23302b"
  mark: "#f6cf9b"
  night-ink: "#fff3e0"
  night-soft: "#d9d3c4"
  night-wall: "#2c3c3e"
  night-surface: "#17211f"
  night-rust: "#b9482a"
  night-rust-over: "#c24d2c"
  night-paper: "#f3e6cb"
typography:
  display:
    fontFamily: Familjen Grotesk
    fontSize: 72px
    fontWeight: 600
    lineHeight: 0.98
    letterSpacing: -0.03em
  h2:
    fontFamily: Familjen Grotesk
    fontSize: 60px
    fontWeight: 600
    lineHeight: 1.02
    letterSpacing: -0.03em
  card-title:
    fontFamily: Familjen Grotesk
    fontSize: 21px
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.02em
  body:
    fontFamily: Geist
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: Geist
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1.4
  command:
    fontFamily: Geist Mono
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  paper: 3px
  panel: 10px
  control: 99px
spacing:
  sm: 8px
  md: 16px
  lg: 28px
  xl: 56px
  section: 96px
components:
  button-main:
    backgroundColor: "{colors.rust}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    typography: "{typography.label}"
  index-card:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.paper-ink}"
    rounded: "{rounded.paper}"
  selected-tab:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.wall}"
    rounded: "{rounded.control}"
---

# Everyplace

## The idea

One oak table, photographed twice from the same spot. By day it stands in an office. Turn the lamp on and it stands in a living room, with an armchair, a bookshelf and a sleeping cat. The notebook, the recipe box, the pencils, the map and the bell never move. Those things are your skills.

That is the whole product in one picture: the room changes, your things stay. Every page, slide or post starts from it.

The landing page is [Home.vue](../../app/components/landing/Home.vue). Its words live in [copy.ts](../../app/components/landing/copy.ts) and its pictures in [public/table](../../public/table).

## Who we talk to

Someone who uses Claude or ChatGPT every day, at work and at home, and has explained the same preference twenty times. They write no code. Developers come second and get one clear place of their own, lower on the page.

## Logo

Keep [the branching E](brand/rutas.svg) exactly as it is: one line that opens into three.

- Set it in the text colour around it: ink by day, cream by night. It has no colour of its own.
- Beside the name, use a 24 px mark, an 18 px Geist 600 wordmark at −0.03em and a 9 px gap.
- Leave a quarter of its width clear on every side. Never animate it.

## Work and Personal

The switch sits in the centre of the header and the lamp does the same job. **Work** is day and **Personal** is night. The page opens on the visitor's own part of the day: Personal from 18:00 to 7:00.

Use these two words, because the product's profiles have the same names. "Home" belongs in sentences, as in "for work and home". This is a story about two halves of a life, so never label it light and dark mode.

## Photography

The pictures were made in Nano Banana 3, starting from one still. Each new one edits a parent, so the camera, the table and the lamp line up to the pixel and one picture can dissolve into the next.

- **Camera.** Eye level, straight on, 50 mm, with the table edge parallel to the frame. The empty wall fills the top 40%, and words go there.
- **Table.** Pale oak, rust-red lamp left of centre, bottle-green notebook, wooden recipe box, white mug of pencils, folded road map, brass bell.
- **Day.** Sage plaster wall, window light from the right with soft leaf shadows, grey office chair and binders at the edges.
- **Night.** The same wall in blue-green, one warm pool of lamplight, mustard armchair with a throw, bookshelf, cat.
- **Objects.** Real, slightly worn and unbranded. Leave out text, screens, robots, glowing lines and people.

To add a scene, open the closest existing still and ask for one change:

> Edit this photograph. Keep the camera, crop, table, wall, light, shadows and grain exactly as they are. Change only this: **[one change]**. No text, no logos, no people.

Make the day picture first. Then make its night twin from the finished day picture:

> Edit this photograph. Same camera, same table, same objects in the same positions. It is now evening: daylight and leaf shadows are gone, the desk lamp is on and lights the table in a warm pool, the wall is deep blue-green. Replace the office chair with a mustard armchair and a throw, and the binders with a bookshelf. Change nothing on the table.

Lay both over the desk picture at half opacity. If the lamp or the table edge shows double, make it again. Each scene ships four WebP files: `name-day`, `name-night` and a narrow `-s` crop of each for phones.

## Colour

Colour comes from the photographs, so the interface stays quiet.

- **Ink and cream** carry all text. Ink on the day wall, cream on the night wall.
- **Rust** is the lamp. Use it for the main button, the numbers on a card and the selected object, and nowhere else.
- **Paper** is anything the user wrote. If it is on paper, it is a skill, a message or a reply.
- **Mark** is a highlighter. It shows which words repeat, or which line of a card produced which part of an answer.
- **Surface** is the plain sheet that slides over the table for details. It is the same colour as the dashboard.

Body text keeps at least 4.5:1 against the lightest or darkest part of the picture behind it. Check it over the picture, because the wall is not one flat colour.

## Type

Familjen Grotesk 600 for headings and card titles. Its slightly odd curves feel handmade beside the photographs. Geist for everything else, as in the dashboard, and Geist Mono only for commands and paths. Headings are sentence case, one or two lines, and never carry a full stop.

## Layout

Everything happens in the centre: heading, one short paragraph, one control, then the table. Change one thing on the table at a time. Never split the screen into words on one side and a picture on the other. The one exception is a very low screen, such as a phone held sideways, where the words need the left and the table moves right.

Objects stand on the table or are held in front of it. Cards, notes and drawers replace panels, so avoid glass, gradients, outlined boxes and icon grids. When there is more to say than the wall can hold, slide the plain sheet over the table and say it there.

Put a provider's real logo beside its name. Keep both the same size as the text around them.

## Motion

Motion is light. When the lamp turns on, its light spreads from the bulb over about a second and a half, and turning it off runs the same thing backwards. By day the leaf shadows sway, and the pointer stirs them. By night a warm glow follows the pointer. Between scenes, the table's contents dissolve in 0.7 s.

Paper drops a few pixels and settles. Nothing bounces, loops for attention or moves the text the visitor is reading. With reduced motion everything changes at once, and without WebGL the same pictures cross-fade.

## Voice

A calm, bright friend. Short sentences, everyday words, British spelling, examples from life: a school newsletter, call notes, a landlord email.

- Say what the person does and gets before naming the feature. Explain "skill" the first time it appears.
- Name the limit in the same breath as the promise, as in "It stays a snapshot, so later edits will not follow it."
- Everyplace is source available, so never call it open source. It is free to use today, so never promise that it always will be.
- No invented customers, counts, quotes or awards. The product is new, and the page may say so.

| Say | Instead of |
| --- | --- |
| Every new chat forgets how you like things | Context loss across sessions |
| You choose which drawers to share with all your chats | Granular access control |
| Paste it into any chat | Seamless cross-platform integration |

## Beyond the landing page

- **Dashboard.** Plain surface, ink, Geist and one rust action. No photographs behind work.
- **Onboarding and empty states.** One object from the table, one sentence, one button.
- **Sharing.** The evening desk with the headline on the wall ([share.jpg](../../public/table/share.jpg)).
