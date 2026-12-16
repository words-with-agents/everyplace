---
name: design-sheet
description: Draws a design system as one HTML page, so a person can see every value, logo and rule and what is missing or contradictory. Use when someone asks to see, check or share a design (a DESIGN.md or design.md, a theme stylesheet, logo files), or before an agent builds from one.
---

# Design sheet

A design sheet is one HTML page that shows what a design's files say and nothing else. The person reads it to find what is missing or wrong, so a gap filled with a likely value hides what they came to find. Do not fix the design. Report it.

## 1. Read the files

Read every text file in the design's folder, and list the logo files. Skip an existing `design-sheet.html`: it is a drawing of older files and it is long.

## 2. Fill the template

Copy [assets/template.html](assets/template.html) to `design-sheet.html` and fill each `SLOT`. Delete a slot's comment once you fill it. In the script, change only `CONFIG`, and copy each mode's selectors exactly as the stylesheet writes them. Build the page with a small script that reads the source files, so nothing is retyped.

The template's script does these, so leave them to it:

- It reads the pasted stylesheet, gives each mode a class and draws every specimen in each mode side by side.
- It draws every color, and every logo on every background in `CONFIG.backgrounds`.
- It finds text under 4.5:1, two values for one name, a name in one file only, a logo no rule mentions, a rule that names a missing file, a font that did not load and a design that names no component library.
- It lists what the sheet still lacks under "This sheet is not finished".

You do these:

1. **Paste each text file, SVGs included, unchanged** into its own `source` script. Write `</` as `<\/` and `<!--` as `<\!--` there, so a file cannot end its script early. Everyplace compares these copies with the files to tell when the sheet is out of date. List in `design-values` every value the design file gives.
2. **Draw with the design's variables.** A value the stylesheet has no variable for gets one in `design-derived`. Never type a color into a specimen.
3. **Draw each component** in its default, hover, focus and disabled state. Write `data-undefined` for a state the files give no value for.
4. **Quote every rule** word for word and number them R1, R2 and so on in file order. A rule is an instruction to the builder, or a sentence with "always", "never", "only" or "no". Sentences from one paragraph or bullet about the same thing are one rule. Draw it followed and broken. If a picture cannot show it, give the reason in `data-not-drawn`.
5. **Mark the pairs.** Put `data-pair` on text in a component, and add `data-stated` when a component or rule in the files names that text and background together.
6. **Build One screen** only from pieces the sections above show.
7. **Add a check by hand** only for a problem the script cannot find, such as two rules that contradict each other. It goes under Failed when the files disagree, and under To look at when a person must decide.

Set `CONFIG.library` only when a file names the component library, such as "Buttons come from `@acme/ui`". Leave it empty otherwise, even if you can tell from the app's code.

A section the files say nothing about keeps its heading and nothing else.

## 3. Check the page

Open it in a browser at 1440 and 390 pixels wide. It is done when `document.documentElement.dataset.ready` is `complete` and nothing overlaps or is cut off. The script compares the values with the files.

## 4. Hand it over

Give the person the page and its counts, then the failed lines in your own words. Say which file to correct for each one. After they correct the files, draw the sheet again from scratch and compare the two lists.

If the design is a skill, save the page as `design-sheet.html` beside its `SKILL.md`. For a skill in Everyplace, publish the folder from disk with `everyplace skills publish <folder> <item id> --version <current version>`. That prints a preview. Show it and get approval before you run it again with `--yes`. Without the CLI, show the change and get approval, then call `update_skill` with the files `get_skill` returns plus `design-sheet.html`. For a shared skill, do the same with `get_skill_proposal_base` and `propose_skill`.
