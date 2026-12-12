---
name: design
description: How to design anything a person will look at. A page, an app screen, a slide, a card. Use before building any interface. A short method that works in one pass, then the moves for depth, then the hard bans.
version: 4.0.0
allowed-tools: Read, Write, Edit, Bash, Glob
tags:
  - design
  - frontend
---

# atris-design

Rules stop bad design. They do not make good design. This file is a method first and a list of bans second.

The failure to avoid is the average. For a page it is a centred headline, a line under it, two buttons, a product window and a row of three cards. For an app screen it is a header, a row of number tiles and a grid of alike cards. Everyone has seen it a thousand times. It reads as made by nobody. If your plan is that shape, start again.

Good work here has five marks. One thing is in charge. There are few words. The picture is made from the product itself. It has depth. Its shape is its own.

## The method

Do these in order, every time, for any kind of design.

1. **Read the taste first.** Open the project's `atris/taste/TASTE.md` and the person's `~/.atris/taste/TASTE.md`, then the notes they link that touch your work. They win over this file. Read `atris/policies/design-seed.md` and `.atris/theme.json` if they exist. Reuse the tokens the codebase already has. If a saved look fits the job, `atris taste canvases` lists them and `atris taste use <name>` prints one to build from.

2. **Say the one idea.** Write one sentence: what this screen is for. One screen holds one idea. Pick the one thing that is in charge of the screen. On a page it is the picture. On an app screen it is the next thing the person will do. Everything else is smaller and calmer, or one step away.

3. **Cut the words.** The first screen of a page carries a brand, one short headline and one action. No line under the headline, no label above it, no list of features. An app screen carries the names and numbers a person needs to act. Nothing on it explains the screen. If a screen needs a caption to make sense, the layout is wrong. Fix the layout.

4. **Make the picture from the product.** Ask what the product handles: rows of work, files, messages, a map of code, looks, money moving. Draw that, in code, as the main thing on the screen. Never stock pictures, never decoration, never a fake dashboard. On an app screen the work itself is the picture.

5. **Name the shape.** Before any code, write the shape in one line: what is in charge, where the words sit, how depth is built. "One object in a shop window, headline small at bottom left." "A desk from above, giant headline at left, a pile of windows running off the right edge." "One full picture edge to edge with the type woven into it." When you make several versions, give each a different shape. A change of colour is not a second version.

6. **Build depth on purpose.** A flat screen is boxes of text. Use the moves below: three layers or more, things lying on top of other things, one very large thing next to very small things, something running off the edge and one direction of light.

7. **Look at it.** Take a picture of your work at desktop and phone width and open the pictures. From a project: `node atris/skills/extract-taste/measure.mjs site <web address or file:// path> <empty folder>` writes `desktop-1.png` and `phone-1.png` there. It runs hidden and opens no window. Fix what you see, then look again. Do this twice or more. Ask each time: is one thing in charge, would a stranger get it in five seconds, does it have depth, can any word go, is every word easy to read. Work you have not looked at is not finished.

8. **Run the check.** `atris slop detect <file>` names the tells a machine can see. Fix every one. A clean run does not clear the Never list below. Many of its lines have no check yet. A run that read 0 files checked nothing. Hold the rest of the list by eye, on the pictures from step 7.

## Depth moves

Each of these is a few lines of CSS or SVG. Use two or three on a screen, never all of them.

- **Layers.** The ground, then the main thing, then something in front of it. Give each its own `z-index` on purpose.
- **Overlap.** Let the picture cover part of the headline, or a small piece sit on top of the picture. Things that never touch look flat.
- **Scale.** Set the headline with `font-size: clamp(4rem, 16vw, 16rem)` and the small text at 12 to 14px. Skip the sizes in between.
- **Bleed.** Make the main thing larger than the screen so it runs off one or two edges, with `overflow: hidden` on the page.
- **Thickness.** A sheet or a window gets an edge: `box-shadow: 0 .3em 0 <a darker shade of its own colour>`. A pile is the same sheet repeated with a small shift.
- **One light.** Every shadow falls the same way. A thing that sits higher throws a longer and softer shadow: `.2em .9em .8em -.3em rgba(0,0,0,.3)` low, `2em 5em 4em -.9em rgba(0,0,0,.5)` high. Never a blurred glow.
- **Tilt.** Turn overlapping things by 2 to 8 degrees, each a different amount. For an object seen from above use `perspective` on the parent and `rotateX(55deg) rotateZ(...)` on the object.
- **Weave.** To put type inside a picture, draw the picture twice in SVG: once behind the type and a few strands of it again in front. Give the type `paint-order: stroke` with a stroke in the ground colour so it cuts what passes behind.

Motion plays once and shows where a thing went. Nothing loops. The screen must look finished with motion off.

## App screens

The same method holds for a dashboard, an inbox, a settings screen or a card.

- One thing in charge means the next action. Show it large and first. Put the rest one step away.
- Use the data a person would have, with a long name, an empty list and an error. Never five tidy rows of made up numbers.
- A table beats a grid of number tiles. A number alone on a tile must mean something by itself.
- No card around every element, no card inside a card, no row of three alike cards.
- Every control has all its states: rest, hover, focus, pressed, off, loading and failed. One button is the main one.
- Touch targets are 44px or more. Text on a phone is 14px or more. Contrast is 4.5 to 1 for text.
- For menus, pickers, tooltips, speed and agent sessions, read [interface.md](interface.md) when your work has them.

## Never

These are binary. One of them on a screen fails it.

- Words: a line under the headline that explains it, a small label above a headline, all caps, an em dash, a dot between words, numbered section marks like 01 and 02, a sentence of two words, made up numbers, the words "quiet" and "real" in copy.
- Type: Inter, Roboto, Arial or Instrument Serif as the default face. A serif headline over a sans body because it is the habit, when no taste file or token asks for it. A font you name and do not load. One word of a headline in italics.
- Colour and ground: purple or indigo gradients, a blurred glow behind the top of the page, gradient text, noise or dither, glass panels. A cream ground with an orange button because it is the habit, when the project's own tokens do not ask for it.
- Parts: a pill above the headline, an arrow on every button, a sparkle icon, a pulsing dot, a coloured left border on a card, an icon in a tinted square above a feature, a big number with a small label.
- Motion: sections that fade in on scroll, anything that loops, a hover that lifts or moves content.

## Go deeper

- [interface.md](interface.md): menus, pickers, tooltips, speed, agent sessions, hover, phone sizes and contrast.
- [lessons.md](lessons.md): every typed lesson and how a lesson becomes a check.
- `atris/policies/atris-design.md` in the project: the long policy, when it exists.
- `atris taste make <look> "<what the page is about>"`: three pages in a saved look, each a different shape, made by the roster's design worker.
- The project's own design gate, when it has one (`npm run audit:design` in atrisos-web).

## When someone corrects you

Write it down the same day. A correction about how this project should look goes in its taste file. A rule that holds for every project becomes one line in [lessons.md](lessons.md), with the person's words and the date. If a machine can check it, add it to `atris slop` so no one has to remember it.
