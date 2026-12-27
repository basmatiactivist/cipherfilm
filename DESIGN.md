---
name: Cipherfilm
description: A private, end-to-end encrypted photo gallery set in ink on warm paper with one deep teal.
colors:
  paper: "#faf7f2"
  paper-deep: "#f3eee5"
  card: "#fffefb"
  ink: "#1f2a33"
  muted: "#4b5963"
  faint: "#5f6c76"
  rule: "#e6dfd3"
  rule-strong: "#cfc6b6"
  teal: "#1f6f6b"
  teal-ink: "#17524f"
  teal-tint: "#e3eeeb"
  danger: "#a3261f"
  danger-tint: "#f8e6e3"
  ok: "#1e6b45"
  ok-tint: "#e4f1ea"
  lightbox-black: "#000000"
typography:
  page-title:
    fontFamily: "Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Times New Roman', serif"
    fontSize: "1.75rem"
    fontWeight: 400
    lineHeight: 1.2
  auth-title:
    fontFamily: "Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Times New Roman', serif"
    fontSize: "1.625rem"
    fontWeight: 400
    lineHeight: 1.2
  day-heading:
    fontFamily: "Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Times New Roman', serif"
    fontSize: "1.0625rem"
    fontWeight: 400
  brand:
    fontFamily: "Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Times New Roman', serif"
    fontSize: "1.1875rem"
    letterSpacing: "0.005em"
  panel-title:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
  body:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
  caption:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
rounded:
  pill: "4px"
  control: "6px"
  card: "8px"
  round: "50%"
spacing:
  grid-gap: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  content-x: "32px"
  touch: "44px"
  topbar: "56px"
  sidebar: "232px"
components:
  button-primary:
    backgroundColor: "{colors.teal}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    padding: "0 18px"
    height: "44px"
  button-primary-hover:
    backgroundColor: "{colors.teal-ink}"
  button-secondary:
    backgroundColor: "{colors.card}"
    textColor: "{colors.teal-ink}"
    rounded: "{rounded.control}"
    padding: "0 18px"
    height: "44px"
  button-secondary-hover:
    backgroundColor: "{colors.teal-tint}"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    height: "44px"
  input:
    backgroundColor: "{colors.card}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "9px 12px"
    height: "44px"
  input-search:
    backgroundColor: "{colors.paper-deep}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "40px"
  card:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.card}"
    padding: "28px 24px 24px"
  panel:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.card}"
    padding: "20px"
  navitem:
    textColor: "{colors.muted}"
    rounded: "{rounded.control}"
    height: "44px"
    padding: "0 12px"
  navitem-current:
    backgroundColor: "{colors.teal-tint}"
    textColor: "{colors.teal-ink}"
  pill:
    backgroundColor: "{colors.teal-tint}"
    textColor: "{colors.teal-ink}"
    rounded: "{rounded.pill}"
  tile:
    backgroundColor: "{colors.paper-deep}"
    rounded: "3px"
  accordion:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.card}"
    height: "64px"
  lightbox-button:
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    size: "44px"
---

# Design System: Cipherfilm

## Overview

**Creative North Star: "Tinte und Papier"**

Ink on warm paper. The signed-in app is a quiet desk: a cream ground (#faf7f2), blue-black ink text, hairline rules in sand, and a single deep teal that marks everything actionable or current. The photos supply all the color; the chrome stays out of their way. Density is calm, controls are generous (44px touch targets throughout), and nothing floats, glows or casts a shadow unless it is a menu or the drag tray.

The serif is a typographic signature held back for a few places: the brand name, day headings in the timeline, page titles and auth card titles, plus album names. Everything else is the system sans. The logo is the app icon's mark, "Photo lock": one teal padlock whose body is the photo, with the ridge and the sun cut out of it. Sources and every size live in design/icon/.

**Key Characteristics:**
- Warm paper ground, ink text, exactly one accent (deep teal).
- Flat: borders and tonal steps carry structure; shadows only on the avatar menu and drag tray (and a faint lift on the selection bar).
- Small radii: 6px controls, 8px cards and panels.
- Serif for headings of time and place; sans for everything operational.
- One hand-drawn icon set (24px grid, 1.8 stroke, currentColor), inline SVG.
- Equal care for phone and desktop: sidebar becomes a bottom tab bar at 860px.
- One system across the web and the Android app: the same tokens, each in its platform's own form.

## Tokens

Every value on this page lives in one file, `design/tokens/tokens.json`. `design/tokens/build.mjs` (plain Node, no
dependencies) writes it into each client:

| Client | Generated file | How it is used |
|---|---|---|
| Web | `web/src/tokens.css` | CSS custom properties, imported first by `styles.css`; dark values under `prefers-color-scheme: dark` |
| Android | `mobile/src/tokens.ts` | `light` / `dark` palettes become Material roles in `theme.ts`; `text`, `radius`, `space`, `stage` are used directly |

What the JSON holds:
- **color**: 26 roles, each with a light and a dark value (paper, paper-deep, card, ink, muted, faint, rule, rule-strong,
  teal, teal-ink, teal-tint, teal-over, on-teal, danger, danger-ink, danger-press, danger-tint, on-danger, ok, ok-tint,
  and the veils and shades). Names are kebab-case in CSS (`--teal-ink`) and camelCase in TypeScript (`tealInk`).
- **stage**: the photo viewer's colors, the same in both modes (black ground, white text, the translucent button states,
  the dark tile badge).
- **type**: roles, not sizes (`page`, `auth`, `dialog`, `brand`, `heading`, `name`, `title`, `body`, `label`, `caption`,
  `small`, `micro`). Each role has a size per platform because each platform has its own base: web 16 px, Android 16 sp.
  The serif roles are the "time and place" ones.
- **space** (the 4-point steps), **radius** (tile 3, pill 4, control 6, card 8), **size** (touch 44 web / 48 Android,
  top bar, sidebar, icon grid, focus ring, measure), **elevation** (the two shadows),
  **motion** (150 and 250 ms, two curves; the loading badge's turn, seal and breathe).
- **contrast**: the text and surface pairs the build checks in light and dark, each with its minimum ratio.

### Changing a token

1. Edit `design/tokens/tokens.json` (for a color, change both `light` and `dark`).
2. Run `make tokens` (or `node design/tokens/build.mjs`). It rewrites the two generated files and refuses if a listed
   contrast pair falls below its minimum.
3. Commit the JSON together with the two generated files. `make tokens-check`, part of `make test`, fails when they
   are out of step.
4. Look at the change on both clients, in light and dark.

Never edit the generated files by hand, and don't add literal colors, radii or type sizes in the clients: add a token
or use an existing role. A new role is added to the JSON once and appears on every platform at the next build.

## Colors

A restrained paper-and-ink palette with one teal and two status hues used only for state.

### Primary
- **Deep Teal** (#1f6f6b, `teal`): primary buttons, links, focus ring, selection, progress fills, selected-tile outline, panel icons.
- **Pressed Teal** (#17524f, `teal-ink`): button hover, current nav text, link hover, accordion titles, secondary-button text.
- **Teal Wash** (#e3eeeb, `teal-tint`): current nav item, pills, avatar fill, hover for secondary buttons, empty-state icon disc, drop veil.

### Neutral
- **Warm Paper** (#faf7f2, `paper`): page, top bar and sidebar ground.
- **Deep Paper** (#f3eee5, `paper-deep`): search field, tile placeholders, hover fills, read-only inputs, empty states, recovery word grid.
- **Card White** (#fffefb, `card`): cards, panels, inputs, menus, selection bar.
- **Ink** (#1f2a33, `ink`): body text.
- **Slate Muted** (#4b5963, `muted`) and **Slate Faint** (#5f6c76, `faint`): secondary text, and placeholder/icon/disabled text respectively.
- **Sand Rule** (#e6dfd3, `rule`) and **Strong Sand** (#cfc6b6, `rule-strong`): hairlines; input borders and open-state borders.
- **Lightbox Black** (#000000): the lightbox ground only.

### Status
- **Brick** (#a3261f, `danger`) on **Brick Wash** (#f8e6e3): errors, destructive buttons, disabled/invited pills, unverifiable tiles.
- **Moss** (#1e6b45, `ok`) on **Moss Wash** (#e4f1ea): confirmation notes, active pills.

### Night
With `prefers-color-scheme: dark` the same tokens turn over: the ink becomes the ground (#161b20 page, #1e252b deep, #1b2127 card), the paper the writing (#ebe5da, muted #b4bcc2, faint #9aa4ab), rules #2b343b and #3e4851, teal lifts to #6cbdb4 (pressed #8fd0c8, wash #1d3532) with dark text on teal fills (#0e1f1d), brick #f08a80 on #3a1f1d, moss #7fcf9f on #1b3326. Every text pair stays at 6:1 or more. The lightbox is black in both.
The Android app uses exactly this night palette (they read it from the same tokens); text on a teal or brick
fill turns dark in dark mode (`on-teal`, `on-danger`), never white on the lighter teal.

### Named Rules
**The One Teal Rule.** Teal is the only accent. Status hues appear only to report state, never to decorate.

**The Photos Carry Color Rule.** Chrome stays paper, ink and teal so uploaded imagery is the most colorful thing on screen.

## Typography

**Serif:** Georgia (with Iowan Old Style, Palatino Linotype, Times New Roman)
**Sans:** system-ui (with -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial)

**Character:** A bookish serif for names of days, pages and the product, set against a neutral system sans. Self-hosted/system faces only (strict CSP, no external fonts).

### Hierarchy
- **Page title** (serif 400, 1.75rem, 1.2; 1.5rem on phones): Timeline, Albums, Trash, Account, Admin, album names.
- **Auth title** (serif 400, 1.625rem, 1.2, balanced wrap): signed-out card headings.
- **Day heading** (serif 400, 1.0625rem): one per capture day in the timeline; also album names in the album grid.
- **Brand** (serif, 1.1875rem): "Cipherfilm" in the top bar; hidden on phones, the mark remains.
- **Panel title** (sans bold, 1.125rem): section headings inside panels, with a teal icon.
- **Body** (sans 400, 1rem, 1.5): running text, capped at 65ch in cards.
- **Label** (sans 600, 0.9375-1rem): buttons, nav items, form labels.
- **Caption** (sans 400, 0.875rem, muted): hints, storage card, info-panel terms (0.8125rem), scrubber years (0.75rem, tabular numerals).

### On the apps
The same roles carry over at each platform's own base size (see Tokens). Android: page titles in the app bar are the
serif at 24 sp, signed-out titles 26 sp, dialog titles 22 sp, day headings 17 sp and album names 16 sp, all at weight
400; everything else is Material's Roboto scale.

### Named Rules
**The Serif Is For Time And Place Rule.** Serif is limited to brand name, day headings, page titles, auth card titles, album names and the labels of memory cards. Buttons, labels, menus and body stay sans.

## Layout

App shell is a two-row grid: sticky 56px top bar, then a body of a 232px sidebar plus fluid content. The top bar is three columns aligned to that split: brand, search (max 640px), actions (Upload, avatar). Content is max 1280px with 24px/32px padding and 112px bottom clearance for fixed bars. Signed-out pages use a centered column (main max 1100px) with a 420px card (640px wide variant).

The top of the library (Timeline on the web, Photos on Android) is one row of memory cards, then the month and day timeline right under it, with nothing stacked in between. The row scrolls sideways (snapping to a card; swipe on Android, arrow buttons for the mouse and the arrow keys on the web) and is hidden when it has no cards. Each card is 3:4 portrait, 8px radius, the cover photo filling it, with its label at the bottom on a soft gradient from `scrim` (bottom) to transparent (55% up): the label in the serif at the heading role (it names a time or a place: "1 year ago", "Rome", "2025 in review"), a small sans line under it in `on-stage`. Widths: 40% of the screen on phones (Android 140 to 260 dp; web 40vw up to 200px under 600px), 180 to 232px on the web otherwise; 12px between cards. A due custom review has a 3px teal ring. The row is a labelled list ("Memories", visually hidden), each card a button whose name starts with its label. The web's arrow buttons are 44px circles in card white with a strong-sand ring, at the row's ends that can scroll, shown only for a fine pointer.

The timeline is a windowed justified-row grid: rows are scaled so every photo keeps its own aspect ratio (clamped 0.4 to 4), 4px gap, target row height 210px (170px under 900px container width, 120px under 520px). A 44px serif day heading precedes each day. A fixed year scrubber on the right edge (44px wide) appears when more than one year exists. Albums are an auto-fill grid of square covers (min 180px, 20px gap). Settings and admin content are capped at 720-760px.

Spacing rhythm is 4/8/12/16/20/24 with 44px as the minimum touch target.

Responsive (max 860px): the sidebar becomes a fixed bottom tab bar (64px plus safe area) of four destinations and More, each a stacked icon and 0.75rem label; storage card, sidebar head and separators hide; top bar brand name and Upload label hide; drop tray and scrubber hide; lightbox info panel becomes an overlay; share dialogs drop to one column. At 600px, button labels collapse to icons, admin rows stack and dialogs become full-width bottom sheets.

Admin is a separate area: the same sidebar slot holds its own navigation (Users, Reports, Storage, Defaults, Server, Activity).

## Elevation & Depth

Flat. Depth comes from hairline borders (sand), tonal steps (card white over paper over deep paper), and dashed borders for drop and empty states. Two shadow roles exist and no others.

### Shadow Vocabulary
- **Menu and tray** (`box-shadow: 0 8px 24px rgba(31, 42, 51, 0.14), 0 2px 6px rgba(31, 42, 51, 0.08)`): avatar menu, context menu, drag-to-album tray, the upload window and toasts.
- **Selection bar lift** (`box-shadow: 0 -6px 20px rgba(31, 42, 51, 0.08)`): the fixed bottom selection bar, shipped alongside a top border.

### Named Rules
**The Flat-At-Rest Rule.** Cards, panels, buttons and tiles carry no shadow. If a surface needs separation, give it a rule line or a tonal step.

## Shapes

Small, quiet corners: 6px controls (buttons, inputs, nav items, menu items), 8px cards, panels, accordions, menus, album covers and the drop veil, 4px pills and filmstrip thumbs, 3px photo tiles. Circles are reserved for avatars, faces of people, the empty-state icon disc, tile badges, selection dots, lightbox prev/next and the loading badge. Borders are 1px sand; selection is a 4px inset teal outline; focus is a 3px teal outline with 2px offset (white in the lightbox). Icons are 24px-grid line glyphs with rounded caps at 1.8 stroke.

## Components

### Buttons
- **Shape:** 6px radius, 44px minimum height (40px in the top bar), 18px side padding, weight 600.
- **Primary:** teal fill, white text; hover shifts to Pressed Teal. Used for Upload and the main form action (full-width in forms).
- **Secondary:** card white, teal-ink text, strong sand border; hover fills Teal Wash with a teal border.
- **Danger:** brick fill. **Disabled:** deep paper fill, faint text, not-allowed cursor.
- **Icon button:** 44px square, transparent; hover deep paper. Labels collapse to icons on narrow screens.
- **Link button:** underlined teal text.
- Hover transitions are 0.15s background-color with a decelerating curve, only when reduced motion is not requested.

### Inputs / Fields
- 44px tall, card-white fill, strong sand border, 6px radius, teal caret. Labels above, weight 600. Hints 0.875rem muted.
- **Search:** 40px, deep paper fill with a transparent border and a leading 18px icon; on focus it turns card white with a teal border.
- **Error:** brick-wash block with brick border and bold brick text. **Read-only:** deep paper fill, muted text.

### Cards and Panels
- Card (auth): 8px radius, 1px sand border, card white, 28px/24px padding, serif title. Panel: 20px padding, max 720px. Empty state: dashed strong-sand border on deep paper with a 64px teal-wash icon disc.

### Navigation
- **Sidebar item:** 44px, 6px radius, muted semibold text and 22px icon; hover deep paper; current page uses Teal Wash fill with teal-ink text. Items: Timeline, Favorites, Albums, People (only when the Android app has indexed faces), Map (unless the server turned the map off), Archive, Locked folder, Trash. Storage card at the bottom: bordered 8px card, lock icon with "Private to you", and a 5px teal meter.
- **Top bar:** brand (mark plus serif name), search (names, dates, places, cameras, albums, people, the text in photos and what is in a photo once the Android app has indexed it; filters show as removable chips above the results), Upload, the notices bell (security and sharing notices, with a count of unread ones), avatar button (40px circle, teal ring on hover or open) opening a 280px menu with Account, Duplicates and similar, Admin (admins), Lock, Keyboard shortcuts, Report a problem, Sign out.
- **Phones:** the sidebar becomes a bottom tab bar of the four first-ranked destinations (library: Timeline, Albums, Map, Favorites; admin: Users, Reports, Activity, Server) plus More; with five or fewer destinations all of them show and there is no More. Each item is a 56 by 30 icon pill over an ellipsised 0.75rem label, the whole item at least 44px; the current destination fills the pill with Teal Wash and turns the label teal-ink. More (three dots) opens a bottom sheet listing the rest in sidebar order with the storage card at its foot; More itself takes the current state when the page shown is one of those. The sheet closes itself when the window grows past 860px. Albums is also current on a shared album's page.
- **Admin:** own sidebar items Users, Reports, Storage, Defaults, Server, Activity.

### Dialogs and Sheets
- Paper dialog, 1px strong-sand border, 8px radius, 24px side padding, a header row of serif title with its 24px icon and a 44px close button. Widths: 560px for help and forms, 640px for sharing, 940px for the two-column Share dialogs (one per album: its people on the left, the owner's invite form and the album's links on the right; for photos: shared albums to add to on the left, a link on the right): the list on the left (1.15fr), the actions on the right (min 300px) after a 1px rule, each side headed by a bold body-size label with a teal 18px icon. Under 860px the columns stack with a rule between them. A long dialog scrolls under its title row, which stays in view.
- Spacing rules shared by every dialog and page: a row of buttons (or a lone button) after text keeps 12px from it,
  text after a form 16px from its button; a link inside a sentence stays part of the line (no 44px block).
- People rows: avatar, then the e-mail and its pills, with the person's buttons under the name on every row: Verify,
  the role menu (the owner's; it replaces the role pill) and More (Remove…, Report…, Block…). On phones More is its
  three dots alone, so the buttons stay on one line.
- A page head keeps its main actions as buttons and the rarer ones under More (a menu under the button): an album's
  Rename and Delete album…; a shared album's Rename, Stop sharing… and Delete album… for the owner, Leave album… and
  Report album… for a member.
- Phones (max 600px): every sharing dialog, Report a problem and Custom reviews is a bottom sheet: full width, top corners 8px, top border only, safe-area bottom padding, a sticky 56px header with a rule under it; full-size buttons in a row share the width. It rises over `motion.medium` unless reduced motion is on.
- An open Block or Report form in a people list takes the row's full width (under the avatar too) and the row's actions move under it. On wider dialogs the report reasons sit in two columns.

### Timeline Tiles
- 3px radius, deep paper placeholder, 12% ink hover veil. Selected tile gets a 4px inset teal outline and a 26px check dot (teal when on). Video tiles carry a 26px dark disc badge (lower left); favorites a filled heart in the same disc (lower right). Unverifiable items show a brick-wash "Couldn't be verified" tile and are never rendered.

### People
- Faces are circles (the one other place circles appear): 120px on the People grid (`.persons`, auto-fill, min 140px), 64px in a person's header, 44px in the lightbox info panel, 1px sand ring, teal ring on hover. Named people use the serif like album names; an unnamed group shows "Add name" in teal-ink sans. Naming is an inline field with Save and Cancel, never a dialog.

### Accordion Cards (Account)
- Native details: 8px radius, sand border (strong when open), 64px summary with teal icon, teal-ink bold title, muted subtitle and a chevron that rotates 180deg over 0.15s. Body padding 4px/16px/16px, forms capped at 420px.
- Grouped under quiet labels (label size, 600, muted; more room above than below), in the same order as the Android
  app's Account: the profile and Storage first; Photos (search, memories, map, shared links); Security (two-step
  sign-in, passkeys (one list, each passkey with what it is for: signing in, the second step, or both), recovery key,
  password, reload, devices, sharing); About; Delete account last. Each device and its last upload is listed once, under Devices.

### Lightbox
- Full-screen black dialog. Top row of 44px icon-only buttons (back, favorite, info, share, edit, download, trash or restore) with the file name and "n of m" beside them (on phones under 480px with six or more buttons, the name drops to its own line under them); Share opens the one Share dialog (add to a shared album, or share by link) and is left out in the trash, the locked folder and when sharing is off. A link to one photo or video opens in this viewer with the mark in place of back, the link's name and expiry as the title, and no prev/next or filmstrip; 44px translucent circular prev/next; filmstrip of 52px thumbnails (4px radius, white border on current); info panel 340px in paper and ink (overlay on phones) showing date, file, size, camera, location and the people in the photo.

### Slideshow
- Full screen in `stage` black, the picture contained (never cropped), a crossfade of at most 0.8 s (a quarter of the interval), a cut with reduced motion. Web: one bar of 44px stage buttons centred at the bottom on `stage-bar` with an 8px radius (count, previous, play/pause, next, 3 s / 5 s / 10 s as pressed toggles, shuffle, video sound, Show on a TV, close); it fades after 3 s without a pointer move or key while the show plays, and the pointer hides with it. "Show on a TV" opens a 380px paper panel above the bar (the info panel's look) and pauses the show. Android: a top bar (close, count) and a bottom panel (previous, a 64px play/pause disc, next; the interval chips, shuffle and sound as switches) on `stage-bar`; a tap shows or hides them, and they hide after 3 s while playing unless a screen reader is on.

### Loading Badge
- One design on both clients (`web/src/loader.tsx`, `mobile/src/Loader.tsx`),
  on a 48 grid: a card-colored disc, the mark centred on it (1.2x the 24-grid mark large, 1.3x small), and on its outer
  edge a ring: a rule track (rule-strong at night) with a teal arc of 26% and round caps turning once per `motion.turn`
  (1.1 s, linear). Ring width 2.5 units large, 5 small.
- Large (`size.loader-large`, 88) with a muted caption saying what is opening ("Opening
  your library…"), centred where the content will be; it also seals the mark once per `motion.seal` (2.4 s): the
  shackle stands open, a 4 by 3 grid of tiles in the disc's color glints across the photo from the top left (the
  website's hero), then the shackle snaps shut. Small (`size.loader`, 20) in front of a busy button's
  words and in status lines, without the sealing.
- Fades in after 0.2 s so a quick load doesn't flash. Reduced motion: no turning or sealing, the full ring fades
  between 35% and 100% over `motion.breathe`. Announced as a polite status with its caption (or "Loading"); the badge
  itself is hidden from assistive tech. On the black viewer the caption turns white; the disc stays a seal.
- For indeterminate waits only. Determinate progress (uploads, downloads, model downloads) keeps its meter.

### Selection Bar, Toasts, Drag Tray, Pills, Meters
- Fixed selection bar in card white with a top rule: Done, the count, Select all or Deselect all, Favorite, Add to album, Download, Move to trash. Up to 1100px wide it stays one row: short labels under the icons and the count as a number.
- Toasts: the result of an action (moss note with Undo, or a brick error with a dismiss button) floats in a card under the top bar, centred on the content, so it is seen at any scroll position. Notes leave after 6 seconds (12 with Undo); errors stay until dismissed. Drag tray: floating card with the menu shadow and dashed-edge chips that turn teal on hover. Drop veil: teal-wash with a 3px dashed teal border. Pills: 4px radius, status-tinted. Meters: 5px (8px large) rule track with teal fill.

## Do's and Don'ts

### Do:
- **Do** take every color, size, radius and duration from the tokens (`design/tokens/tokens.json`), on both platforms.
- **Do** use teal (#1f6f6b) as the only accent and Pressed Teal (#17524f) for hover and current text.
- **Do** keep controls at 44px minimum and radii at 6px (controls) and 8px (cards).
- **Do** use the serif only for brand, day headings, page titles, auth titles and album names.
- **Do** separate surfaces with 1px sand rules or paper tone steps.
- **Do** draw icons from the shared 24px, 1.8-stroke inline set in `currentColor`.
- **Do** say plainly when something cannot be verified or recovered; use brick for errors and moss for confirmations.

### Don't:
- **Don't** edit `tokens.css` or `tokens.ts` by hand, or put literal hex values into a client.
- **Don't** add shadows to cards, buttons or tiles; shadows belong to menus and the drag tray.
- **Don't** introduce a second accent hue or tint the chrome with photo-derived color.
- **Don't** use the serif for buttons, labels, menus or body copy.
- **Don't** use external fonts, CDNs or icon fonts.
- **Don't** draw the padlock mark anywhere beyond the logo, the app icon, the favicon and the loading badge.
- **Don't** use the platform's own spinner (`ActivityIndicator`) for a wait; use the loading badge.
