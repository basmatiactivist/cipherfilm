# Memories: On this day, trips, year recaps, custom reviews and the slideshow

Everything here is worked out on the device from the decrypted capture dates and coordinates. There is no endpoint
for it and nothing is stored: the results live in memory and are worked out again when the library changes. The
server sees only the thumbnail requests for the covers, the same requests the grid makes. One setting (Account ›
Memories on the web and Android) turns them off on that device. Custom
reviews are the exception to "nothing is stored": they are saved, encrypted, for all the person's devices (below).

The rules are written once in TypeScript (`web/src/memories/`), used by the web app and by the Android app (the
`@memories` alias). `web/src/memories/testdata/trips.json` holds a library and the trips and recap it must give; the
tests (`trips.test.ts`) check it.

## The memories row

At the top of the timeline (web) and Photos (Android) the memories are one row of large cards that scrolls sideways,
as in other gallery apps; the month and day timeline starts right under it. The order is `web/src/memories/row.ts`
(both apps, tested in `row.test.ts`): On this day ("1 year ago", "2 years ago" …), the custom reviews that are due,
the six newest trips, the other reviews, then the year recaps ("2025 in review"). A card opens what it opened before:
On this day the viewer with that year's photos, a review or a year its story, a trip its page. The row is hidden when
it has no cards, and with Memories off. On the web the place file (for the trip names) is read a moment after the
timeline shows; until then the row has no trips. Reviews are managed in Account › Memories › Custom reviews.

## On this day

Photos taken within three days of today's date in each earlier year, one card per year (`memories.ts`); a year with
more than 200 shows 200, spread over their time.

## Trips

1. **Home.** The photos with a location are put into cells of 0.25° (about 25 km). Home is the cell with photos on the
   most different days (not the most photos, so a busy holiday doesn't win), and its photos' median position. A year
   with photos on at least 30 days has a home of its own, so a move is followed; other years use the whole library's.
2. **Away.** A photo farther than 80 km from its year's home is taken away.
3. **Trips.** Days with photos taken away, at most one day without photos between them, make a trip; a day with photos
   only at home ends it. A trip needs at least 5 such photos on at least 2 days (a day out isn't a trip). Photos
   without a location taken between a trip's first and last photo belong to it.
4. **Name.** The place holding at least half of the trip's located photos ("Rome"), else such a region ("Tuscany"),
   else the country, else the countries ("Italy and France"), with the months ("May 2026", "May – June 2026"). Place
   names come from the GeoNames file in the apps (docs/MAP.md); towns are named as the file names them, countries and
   months follow the app's language on Android.

A trip shows as saved once an album holds at least 80% of its photos. "Save as album" makes an ordinary album, named
like the trip, with an encrypted name like every album; that is the only time anything about a trip reaches the server.

## Year recaps

Every earlier year with photos, and the current year from December. A recap counts the photos, videos, days and
countries, lists the five places and the five named people (when faces are on) in the most photos, the year's trips,
and shows four photos for every month: favorites first, spread over the month, then one photo from the middle of each
day, spread over the days, then (a month with photos on fewer than four days) others of those days, spread too
(`recap.ts` `highlights`). Videos and screenshots are left out where a month has other photos; nothing without a
thumbnail is shown.

## Custom reviews

A search the person saves ("dogs", "Anna in Zürich", "beach 2019"), played as a story like the year in review, daily,
weekly or monthly, with other photos each time. Made, changed and deleted in Account › Memories › Custom reviews on
the web and Android; they show as cards in the memories row, the due ones first. The rules are in `web/src/memories/custom.ts` (web and Android), checked
against a fixture (`testdata/custom.json`).

- **What it shows.** The search runs on the device exactly like the search box (words, people, places, dates,
  favorites, videos, text in photos, what the photos show), its close matches only, with that device's explicit
  filter (docs/SEARCH.md "Explicit content"). Nothing damaged, trashed, in the locked folder or without a thumbnail.
- **When.** A review is due once a day, a week (Monday to Sunday) or a calendar month, in local time, until it is
  watched on any device. A new review is due at once.
- **Other photos each time.** The photos not shown lately come first; when fewer are left than the review shows, those
  shown longest ago fill up. They are spread over the months they were taken in (the months in a random order, one
  photo from each in turn, a favorite twice as likely, screenshots and videos only where a month has nothing else).
  The randomness is seeded by the review and the period, and what a period showed is remembered, so the story is the
  same when opened again in that period, also on another device. Up to 600 shown photos are remembered per review.
- **The story.** The cover (the review's name, "12 of 214 photos", the period), the photos by year (at most six a
  slide), the end ("Next one tomorrow").
- **Notifications (Android).** Optional per review: "A review is ready", hidden on the lock screen, between 9:00 and
  21:00, at most once a period. The background task can't read the reviews (no master key there), so the app keeps an
  on-device list of review ids, how often, when last watched and whether there were photos; no names, no searches.
  The web shows the row only.
- **Google Play.** The Android app from Google Play never shows a review whose search or name is an explicit search
  word, and needs the search model on the device to check that; such a review stays in the document for the other
  devices.
- **Stored.** One document per account (`user_blobs` "reviews", docs/CRYPTO.md), encrypted with a subkey of the master
  key and padded to steps of 4096 bytes: the reviews (name, search, how often, how many photos, notify), what each
  showed, and deleted reviews' ids for 90 days (so a device that hadn't seen a delete can't bring one back). The
  server sees that the document exists, its padded size and when it is written: when a review is made, changed or
  deleted, and once when a due review is watched. At most 20 reviews.

## Slideshow

Full screen on black, the photos one after another. It starts from the viewer (its slideshow button, or S on the web;
so also from a memory, a search or a shared album), from a page's Slideshow button (web: an album, a trip, a person,
favorites, the archive and the locked folder; Android: an album, a trip and the locked folder) and from a selection
(web: More › Slideshow; Android: the selection's More, or its own button in the locked folder and a shared album).
The rules are in
`web/src/memories/slideshow.ts` (both apps, tested in `slideshow.test.ts`):

- **What it shows.** The photos and videos of the list it was started from, in its order: nothing in the trash or
  unreadable, nothing without a picture. Items of the locked folder only when it starts inside the locked folder (and
  there only those); archived items only when that list holds them (an album, a search, the archive; not the
  timeline). On Android and the web it ends when the locked folder closes; on Android also at lock and sign-out.
- **Order.** As listed from the photo it started on, or shuffled (the photo on screen stays first). The show goes
  round: after the last photo comes the first.
- **Timing.** 3, 5 or 10 seconds a photo (5 to begin with); a crossfade of at most 0.8 s, a cut with reduced motion. A
  video plays to its end, without sound unless the sound switch is on; one that can't play here shows its still for
  the interval. Play and pause, previous and next; Escape or Back ends it, on the photo it ended on when started from
  the viewer.
- **No new requests.** The pictures are the previews and thumbnails the viewer loads (decrypted in the app, kept in
  memory), the next ones loaded ahead; videos play the way the viewer plays them. The web keeps the choices in this
  browser (local storage: interval, shuffle, sound), Android for as long as the app runs. Android keeps the screen on
  while the show plays and pauses it when the app leaves the screen; the web asks the browser to keep the screen on
  where it can.
- **On a TV (web).** A small "Show on a TV" note explains that the browser's own Cast… or Present menu can show the
  tab on another screen, and that the photos are decrypted in the browser and then sent over the local network to
  that screen. The app adds no casting code and talks to no other origin.

## Not included

- Items in the trash or that couldn't be verified never count; an item in the locked folder never counts either.
  Archived items are left out of On this day but still count for trips and year recaps (docs/EDITING.md).
- No aesthetic scoring: the search models don't give one, so highlights are favorites, then spread over the days.
- The web app is in English; town names are those of the place file (English or local), not translated.
