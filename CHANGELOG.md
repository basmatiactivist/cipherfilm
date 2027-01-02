# Changelog

All notable changes to Cipherfilm are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). The release workflow copies the section of the tagged
version into the GitHub release notes, so a release cannot be published without an entry here.

## [Unreleased]

## [2.19.0] - 2027-01-02

**Update the phones with the server:** single sign-on on Android and connecting a phone by QR code need the server and
the Android app at 2.19.0. An older app can't start single sign-on with this server and doesn't read the new pairing
code; everything else keeps working. Shares without places now hold back the original of more files (motion photos
with a trailer, videos with maker-specific metadata), because their place couldn't be ruled out.

### Added

- Web: selecting is quicker. A faint check shows on a photo under the pointer; clicking it selects the photo without
  choosing Select first. Each day's heading has a check that selects or deselects the whole day. With Shift held, the
  range a click would add is marked before the click. In select mode a magnifier opens a photo and keeps the selection,
  and deselecting the last photo ends select mode.
- Android: while selecting, each day's heading has a check that selects or deselects the whole day.
- Android: Photos and Favorites can show only photos or only videos. All, Photos and Videos sit under the title, one
  tap switches, and each screen keeps its choice until you sign out or close the app. Selecting, also a whole day,
  takes only what is shown.
- Android: uploads from Upload in Photos or shared from another app keep going while you use the rest of the app. In
  the background closes the upload screen without stopping; a line on Photos shows how far they are and opens it
  again, with Stop. An upload started meanwhile joins the one running. When they are done, the app asks whether to
  remove the uploaded photos from the phone (at once, or when you come back to the app); failed ones can be tried
  again.
- Android: with Only on Wi-Fi off, a new switch Not while roaming (on by default) keeps the automatic backup from
  using mobile data abroad; it waits until the phone is no longer roaming. Back up now still works while roaming.

### Fixed
- Web: after a dialog or menu is closed with the mouse, the button that opened it no longer shows the keyboard focus ring (it looked bigger than the buttons beside it).
- Web: a tall photo such as a phone screenshot is scaled down to fit the viewer instead of overflowing it and scrolling.

- Web: buttons after a small button no longer sit lower than the first one (selection bar, users list).
- Web: the share-by-link form is compact: the link's lifetime is one row of joined buttons, the button its own size.
- Web: admin pages use the width of a desktop screen. The single sign-on page is compact: fields side by side, Test connection next to its heading, the redirect address
  with its Copy button on one line. Admin pages no longer repeat the page title as the first card's heading.
- Web: the keyboard shortcuts list shows its groups side by side on a wide screen, and lists the new ways to select.
- Web: on a phone the viewer's actions stay on one row; the trash button no longer wraps to a line of its own.
- Android: Account › Sharing no longer says Loading… for ever when sharing is stopped or the list can't be loaded;
  it says why, with Try again. Your links loads again each time the screen shows, so a new link is there.
- Web and Android: a file without a file type gets the same kind (photo, video or other) in the browser and on the phone.

### Security

- Android single sign-on starts with the app's own request for a one-time start token, and the browser opens only that
  token; a start link that names the app and its check value itself is refused, so a web page in the browser can no
  longer start one on its own. After the identity provider, the browser no longer jumps back to the app by itself:
  the page shows the account's e-mail and asks to continue only if you just started signing in from the Cipherfilm
  app on this phone, and Cancel ends that sign-in on the server. So another app that claims the app's address can't
  quietly take a sign-in or sign-up started elsewhere. Update the app: older versions can't start single sign-on
  with this server version.
- The QR code of Account › Connect a phone is now plain text that only the app's own scanner reads, no longer a
  cipherfilm:// address the phone's camera app could hand to another app that claims it. Scan it in the app with
  Scan code from the web; update the app first, older versions don't read the new code. The app still reads the old
  code in its scanner, and an old code opened with the camera app only opens the scanner.
- Web and Android: with "Include places" off, a photo or video could be shared with its original file, and so with
  its place, when the place sat where the upload didn't look. Such files now go without their original (a video asks
  first): a motion photo whose video holds a place, or a photo with other data after the image; a video whose place
  is in a track of its own (GPS telemetry, subtitles), in XMP or in a box that isn't read, or whose file couldn't be
  read through; a photo whose GPS block the browser's reader couldn't read, or whose GPS block another page or the
  thumbnail part of its EXIF points to; and on Android a WebP with a second EXIF block.
- Web and Android: a photo whose details could only be checked against an older copy, and which was cropped or
  turned, is drawn anew with the crop instead of leaving as its uncropped pixels when downloaded or shared.
- Sharing an album for the first time, its first link, and adding album photos that aren't shared yet ("Review and
  add" on the web, "Share new photos" on Android) now show the photos as thumbnails, all selected, and add only those
  you keep selected; a tap or click leaves one out. Archived photos are no longer offered there. The album's list of
  photos comes from the server, so a server could otherwise have slipped other photos of your library into what you
  share. On Android a photo in the trash is never added to a shared album.
- Server: one member of a shared album can hold at most a fifth of the album's 10,000 comments, so one member alone
  can no longer use up the cap and stop everyone else commenting.
- Server: Admin › Activity shows every kept entry of each part (500), not only the newest 100, so one account making
  and revoking links, or changing its own sign-in, can no longer hide the other accounts' entries there.
- Server: an invite made from a session stops working as soon as that session has reached its end or gone unused for
  longer than the account allows, not only once the ended session is cleaned up.
- Server: a single sign-on refused because of the groups, for someone linked to no account, is no longer logged under
  the e-mail the identity provider sends (it may be unverified or another person's), so it can't push a real account's
  own sign-in entries out of the activity log.
- Server: a link page's photo list gives up its place among all links' lists before it sends the answer, and the answer
  has a time limit, so a client that stops reading can no longer hold up other links' pages.
- Android: photos in shared albums and in your library are checked as strictly as in the browser. A photo whose size or
  number of parts on the server doesn't match its encrypted details shows as not verified instead of opening; whether it
  is a photo or a video always comes from the encrypted details, and a date that can't be shown no longer breaks the grid.
- Web and Android: a photo or video uploaded without a file type could be shared with its original file, and so
  with its place, while "Include places" was off. Such files now go without their original (a video asks first).
- Web: a few more checks against a misbehaving server (names in notices, comment paging, album addresses, search).
- Web and Android: Duplicates never suggests keeping a photo that anyone with the account's public key could have
  added over your own copy of it, so your own copy is no longer chosen for the trash in its place.
- Android: choosing another server, or none, deletes the previous account's key behind fingerprint unlock.
- Web and the command-line tool: a crafted photo can no longer hang the viewer or the import while looking for a
  motion photo's video, and a crafted HEIC no longer freezes the page while its details are read at upload.
- Command-line tool: an export that continues a stopped download keeps the parts only if they came under the same
  item key, and refuses a link or any other non-regular file in its partial folder on every system, Windows too.
- Web and Android now run the same checks on what the server sends, always the stricter of the two: the web refuses
  malformed password settings before signing in and keeps nothing of a photo that fails its checks, and Android
  refuses a shared album of an unknown kind or with the wrong owner.
- Web and Android: a library shared only for chosen people now adds photos only by faces that your own unlocked
  devices found. The search index can be written with your account's public key, so a misbehaving server could have
  made up faces to get other photos into the share. The phone that indexes finds the faces of older and background
  entries again once, after everything else; until it is done, the shared library gets no new photos by people.
- Web and Android: revoking an album link while the server leaves the album out of its list no longer says the link
  was revoked. The revoke fails, and the album still gets its new key as soon as it is listed again.
- Web and Android: renaming a shared album while its new key is still due makes the new key first, so someone who
  lost access can't read the new name. If the key can't be made right now, the rename waits.
- Web and Android: comments by people who are no longer in a shared album show as "couldn't be verified". With the
  server's help, a former member who kept the old key could otherwise add comments that looked genuine and dated
  from before they were removed.

## [2.18.0] - 2026-12-27

**Update the phones with the server:** comments, partner sharing, single sign-on, motion photos, the one Passkeys page
and Save to my library need the server and the Android app at 2.18.0. Older apps keep working for photos and sharing;
they don't show the new features. The stronger password hash is applied at the next sign-in with the password.

### Added
- Android: change your password under Account › Change password. Like on the web, it gives you a new recovery key,
  shown first with Copy and Share; once you save, the old recovery key stops working (docs/CRYPTO.md).
- Devices signed out by a password change or an account recovery elsewhere now say so ("Your password was changed on
  another device, and a new recovery key replaced the old one") instead of only "signed out from another device".
- Make a collage or an animation from selected photos, on the web and Android: a collage of 2 to 9 photos (grid or
  one big photo, move, zoom and swap them, thin gaps or none), or a short looping video of 2 to 30 photos. It is made on
  the device and added as a new photo or video with the date of the newest one; the photos stay as they are.
- Slideshow on the web and Android: from the viewer, an album, a trip, a memory and a selection; full screen, a
  crossfade (a cut with reduced motion), 3, 5 or 10 seconds a photo, shuffle, videos played to their end with a sound
  switch. Android keeps the screen on while it plays. On the web, a "Show on a TV" note explains the browser's own Cast
  or Present menu.
- Motion photos and Live Photos: Android motion photos and iPhone Live Photos (photo and MOV uploaded together on the
  web, from Android or with `cipherfilm import`) show "Live" and play once when opened (Account settings can turn
  that off; nothing plays with reduced motion); hover or Live on the web, press and hold on Android plays them again.
  The moving part is its own encrypted item, hidden next to its photo and trashed, restored, deleted and shared with
  it, never with a place you didn't include. Older Android apps show it as a separate short video (docs/MOTION.md).
- Comments and hearts in shared albums, on the web and Android: everyone in the album can give a photo or video a
  heart and comment on it or on the album, with a count of new comments. Comments are end-to-end encrypted and signed
  by their author; one that doesn't check out shows as "couldn't be verified". Authors delete their own, the owner any;
  blocked people's comments are hidden, and a comment can be reported. Needs the server and the apps of this version.
- Share your library with a partner, on the web and Android: Account › Sharing › Share your library shares your whole
  library, or photos from a date on, or only photos of people you named (from the faces found on your devices), with
  or without places, with up to five people on the same server. Inviting works like a shared album (look up, Verify
  encryption, invite); they can view and download, never add, change or share further, and it doesn't count toward
  their storage. Your unlocked devices keep it in step in small, resumable passes: new photos are added, photos you
  delete, move to the archive or the locked folder leave (archived photos are never shared), and turning places off
  removes them from what is shared. Photos from the phone's background backup are added the next time you open
  Cipherfilm with your password, on the web or the phone. Removing someone gives the share a new key; stopping ends
  it for everyone. Members see it under Shared with me as "<e-mail>'s library", or on the web merged into their
  timeline (Show in my timeline, marked as theirs). The server learns that a share is a library share and how its
  size changes (docs/SHARING.md §19, docs/THREAT_MODEL.md).
- Save to my library: a member of a shared album or library can save a copy of a photo or video, or all of them, into
  their own library (a real copy under their own keys, with the shared capture date, and the place only if it was
  shared). Downloading the originals of a shared album, one or as a ZIP, works as before.
- `cipherfilm export --shared` exports the albums and libraries others share with you, read-only, into a folder per
  album under `Shared/`, checked like the apps check them (docs/TOOLS.md).
- **Single sign-on (OpenID Connect).** Sign in with your identity provider on the web and Android; its groups decide
  who may use the server, who may create an account without an invite and, optionally, who is an administrator. The
  password still unlocks the library: neither the identity provider nor the server can open it. Optional or required,
  set up under Admin › Sign-in with SSO or with `SSO_*` settings in `.env`; `cipherfilm sso-unlink` and `sso-off` on the
  server as the way back in ([docs/SSO.md](docs/SSO.md)).

### Changed
- Stronger password protection: new passwords, password changes, recoveries and new share link passwords now use
  Argon2id with 128 MiB (was 64 MiB), and existing accounts are raised to it at their next sign-in with the password.
  Signing in takes a little longer on a phone. A device short of memory says so plainly and signs in
  without the raise (docs/CRYPTO.md §2).
- Android: simpler and the same everywhere. Add to album also adds to shared albums (asked first: Cancel leaves
  everything as it was), Share is a copy or a link in the viewer and the selection, an owner's shared album has one
  screen, and its Share goes straight to inviting or making a link. One Passkeys page in Account (each passkey for
  signing in, as a second step, or both). Uploads no longer end in the delete prompt (Remove from phone is a button),
  Free up space confirms once, rarer actions are under More, shorter texts. Admin shows free disk space under Storage.
- Web: one Share… per album, in the viewer and for a selection, with both ways in one dialog: invite people or add to a
  shared album, or make a link. A shared album's people and links are in the same dialog.
- Web: one Passkeys page under Account instead of Sign in with passkey and the passkeys under Two-step sign-in. Each
  passkey says whether it signs you in, is your second step, or both; adding one asks what it is for. Admin shows the
  disk's free space under Storage only.
- Memories are one row of large cards at the top of the library (web and Android): On this day ("1 year ago"), your
  reviews, the newest trips and year recaps ("2025 in review"), scrolled sideways; the timeline starts right under it.
  Custom reviews are managed in Account › Memories.
- Web: simpler sharing. Sharing an album goes straight on to inviting, and Verify encryption opens in its own dialog.
  In People every person's buttons sit under their name: Verify, the role menu (the role is no longer shown twice)
  and More with Remove, Report and Block; an invitation keeps Report and Block under More too.
- Web: an album's rarer actions are under More in its head: Rename and Delete album; for a shared album also Stop
  sharing, or Leave and Report for a member.
- Web: shorter explanations for places and original files (adding to a shared album, making a link), links, memories,
  custom reviews, duplicates and the sharing fingerprint.

### Fixed
- Web layout: buttons no longer sit on the text above them (share dialogs, Make link, Account, Reset your password);
  links inside a sentence no longer spread its lines apart; a long album name no longer pushes "Add to shared album"
  sideways on phones; the selection bar stays one row on tablets, with readable album buttons on phones; long dialogs
  keep their title in view; Report a problem and Custom reviews open as sheets on phones; the server facts stack on
  phones; "Show on the map" lines up with the details; a long file name no longer wraps in the editor's title.
- A "password used" notice that appears a while after a newer notice was read now counts as unread on the bell, on
  the web and Android.
- Android: a photo whose name starts with spaces and dots is shared and saved under a proper file name.

### Security
- Cipherfilm's post-quantum encryption (X-Wing) is now checked against the official test vectors of the
  X-Wing specification (draft-connolly-cfrg-xwing-kem-11) on the web, Android and the command-line tools; it matches.
- Single sign-on: many addresses, or one account of the identity provider from many addresses, can no longer fill
  the server's store of sign-ins under way and keep other people from signing in with single sign-on.
- Single sign-on: changing the allowed or admin groups (or other SSO settings) in Admin, or removing an account's
  link, now also ends the single sign-ons under way, so none of them can still sign in or make an administrator.
- Single sign-on: when "SSO counts as the second step" is on, such a sign-in no longer strengthens the password hash
  of an account with two-step sign-in, which would store a new password proof without the account's own second step.
- Restoring a backup (after-restore) now keeps single sign-on links and settings as they were before it, and each
  account's pinned keys and shared-library settings, so a restore can't bring back a removed link or older sharing
  choices.
- Web upload: a photo's place is read from the whole file (it was missed when the EXIF came after a large first
  part), and on the web and Android a photo with more than one EXIF block counts as one that may hold a place, so a
  share without places gives only its preview.
- Motion photos: a photo and its video of which only one is in the locked folder are no longer linked, so adding the
  photo to a shared album never takes the locked video along.
- Web: a collage or animation being made from photos in the locked folder closes when the folder closes.
- `cipherfilm export --shared` checks each owner against your account's own pinned keys, as the apps do, instead of
  trusting a new export folder's first sight.
- The command-line tools and web downloads treat names like "NUL .jpg" as the Windows device names they are.
- Updates of the single sign-on libraries (go-oidc, go-jose, x/oauth2) no longer merge by themselves.

## [2.17.0] - 2026-12-27

**Update the phones with the server:** connecting a phone with a QR code needs the server and the Android app at
2.17.0. Passkeys through the browser now need Android 2.16.0 or later; older apps are asked to update.

### Added
- Connect a phone with a QR code: on the web, Account › Connect a phone shows a code; on Android, "Scan code from the
  web" on the sign-in screen (or the phone's camera app) reads it, both show the same 6-digit code, and after Allow on
  the web (with the password and the second step) the app is signed in and unlocked without typing the password.
  The code works 2 minutes and once; the master key goes to the phone sealed to a one-time post-quantum (X-Wing) key,
  and a MAC from a secret only in the code stops the server from putting in its own key (docs/CRYPTO.md, "Connecting
  a phone with a QR code"; docs/THREAT_MODEL.md). After Allow, the phone asks "Sign in as <e-mail> on <host>?" before
  it signs in, so a code from someone else's screen shows their account; connecting to another server or account than
  the one before deletes what the phone kept for that one first, so nothing of the two mixes. The activity log shows
  "connected a phone". The Android app now asks for the camera, only on this screen; the code is read on the phone,
  without Google Play services.
- Verify encryption, on the web and Android, replaces the safety code: per person, a status that says what your device
  can tell (verified in person, key unchanged since, key changed, can't be checked), a QR code to scan from the other
  person's screen (Android, and browsers with a camera that read QR codes), and a 60-digit number to compare. Opens
  from an album's People, an invitation and Account › Sharing, which now lists the people you share with. On Android
  it closes when the app locks or signs out, also when a link opened it, and forgets whom it showed.
- Share straight from a photo, on the web and Android: Share in the viewer offers Share by link… for that photo and
  Add to shared album… (a shared album you may add to, or one of your albums, which is then shared). On Android the
  same menu still sends a copy to another app.

### Changed
- A share link to a single photo or video opens it straight in the full viewer instead of a grid with one tile.
- Web on phones: the bottom bar shows Timeline, Albums, Map and Favorites with larger touch targets and a clear
  current state; More opens a sheet with the rest (People, Archive, Locked folder, Trash) and the storage meter. The
  admin area works the same way. The desktop sidebar is unchanged.
- Web: the share, people and link dialogs are wider; with room, the people (or links) and the invite form (or new
  link) sit side by side. On phones these dialogs, and the block and report forms in them, open as full-width
  bottom sheets.

### Fixed
- Shared albums, web and Android: the owner's device now decides on its own when an album needs a new key after
  someone lost access (a member removed or no longer listed, a link revoked or expired), instead of waiting for the
  server to say so. A key change that fails is tried again at the next unlock, and expired links never get the new key.
- Shared albums, web and Android: removing or moving a photo's place while a shared album can't be verified now also
  takes the place and the original out of the album's copy (nothing new is shared until it checks out again).
- Server: the hourly invitation limit can't be passed by sending invitations at the same time, and an album can no
  longer take the id of an existing share.
- Android: photos and videos without a date of their own (saved from social and messaging apps, screenshots, edited
  exports) no longer land on the day the backup or an upload sent them, but on the date the phone knows for the file.
  Those already uploaded from the phone move to that date by themselves (docs/EDITING.md).
- Web and Android: a photo's date also comes from the EXIF CreateDate or DateTime when DateTimeOriginal is missing,
  with its time offset; on the web, videos get the date they were filmed instead of the file's date.
- Web: the Name field of a new link to selected photos had no field styling.
- Web: a crafted HEIC file no longer freezes the page during upload; it uploads without its EXIF details.
- Android: a sharing notice no longer takes down the notification of a sign-in or two-step notice that was only
  pushed out of the list, not dismissed.
- Web and Android: a shared album no longer shows your own photos that you moved into the locked folder; they stay in
  the album for its members.
- Web: Share… on one of your albums asks under "Share “album”" instead of "Add to “album”".
- Android: a new link says "this item" or "these 3 items" (an album link "this album") instead of always "these
  photos".
- Web and Android: a place you set on a photo without one and then removed is no longer added back from the file.

### Security
- Web and Android: a key you replaced by verifying a person's new key no longer comes back from another device's older
  copy of your trusted keys and shows as "Key unchanged". The list now remembers removed keys; apps before 2.17
  ignore that and may show the old key until a 2.17 device has merged the list again.
- Web and Android: "Start a new list" under Account › Sharing no longer takes the keys of a server copy older than
  the one your device saw.
- Sharing without places: a photo now goes with its original file only when the app read the file for a place at
  upload and found none. A WebP or PNG, a photo whose file couldn't be read or holds XMP data, or one uploaded before
  this version is shared as its full-size preview instead, since its file may hold where it was taken.
- Android: wrong passwords typed into the locked app (unlocking, the locked folder, Account) now wait after 5 tries:
  30 seconds, doubling up to an hour, also after restarting the app or the phone; setting the clock forward doesn't
  skip it.
- Android: an upload that fails partway no longer sends a thumbnail encrypted with a wiped key.
- Android: a video can no longer play segments decrypted for another video listed under the same id.
- Web and Android: after a change on this device, an older copy of the photo's details the server lists again is
  no longer shown as current.
- Server: model downloads passed through to older apps are limited to 20 per account per hour; a sign-in try
  refunded after its 15-minute window no longer gives the next window an extra try; and a browser signed out while
  its own sign-out request ran no longer stays a known browser.

### Removed
- The sharing rules screen, on the web and Android: sharing, inviting, accepting and links no longer ask you to agree
  to rules first. Blocking and reporting a person stay as they are.
- Passkeys through the browser (Android, for a private server): the older one-time key of apps from 2.15.0 and
  before is no longer answered; only the post-quantum (X-Wing) one is. Such an app is asked to update first.

## [2.16.0] - 2026-12-26

**Before updating the server:** update every Android app of your accounts to 2.16.0 (at least 2.15.0). The server now
refuses photos and index entries sealed the old way, so Android apps older than 2.15.0 can no longer back up.

### Added
- Android: after a backup or an upload from the phone, Photos and the Backup screen suggest Free up space with a
  quiet card, because photos left in the phone's gallery aren't protected by Cipherfilm. Not now hides it for a
  week; it can be turned off for good (docs/SEARCH.md).
- Android: the auto-lock choice says that "Immediately" or locking when the screen turns off protects best.
- Shared albums, on the web and Android (docs/SHARING.md). Share an album with people on the same server by e-mail;
  each can view it, or view it and add their own photos. Invitations wait under Albums until accepted, after the app
  checked who sent them. Places are left out unless you include them, and then photos with a place go without their
  original file. Compare a safety code to be sure a key is the person's; a key that changes stops sharing with them
  until you compare again. Removing someone gives the album a new key. Administrators can turn sharing off for the
  server or for one account. Keys go to members post-quantum (X-Wing), and every change is signed with Ed25519 and
  ML-DSA-44 together.
- Share links, on the web and Android: share an album or a few photos with people who have no account, with an
  optional expiry and password; the key is only in the link, so the server can't open them. Copy (on Android: share)
  a link again, list your links (Account › Shared links on the web, Account › Sharing on Android) and revoke them.
  The link page shows the photos, a viewer and downloads, and leaves an account signed in in the same browser
  untouched. Revoking an album link gives the album a new key; its other links, those with a password too, keep
  working.

- Safety for sharing, on the web and Android (docs/SHARING.md section 17). Before the first share, invitation or link,
  a short screen with the sharing rules, accepted once. Block a person from an invitation or an album's people: their
  invitations and notices no longer reach you, and they aren't told; Account › Sharing lists whom you blocked, with
  Unblock. Report a person or an album to the administrators of your server, with a reason and a short note (never
  photos); administrators find reports under Administration › Reports and can dismiss them or turn sharing off for the
  account.

### Changed
- libsodium 1.0.23 on the web (libsodium.js 0.9.0) and in the Android app, with its post-quantum signatures
  (ML-DSA-44), which sharing's signatures use (docs/SHARING.md section 11).
- The administrators' activity log also lists sharing: who shares an album with whom, joins, leaves or is removed,
  and links made and revoked (never album names or photos). What the server learns from sharing is in
  docs/THREAT_MODEL.md. Sharing works only between people whose apps are this version, on a server of this version.

### Security
- Sharing notices from other people are kept apart from sign-in and two-step notices, so many invitations can't push
  those out or hide them; one person causes at most 10 sharing notices an hour. Open invitations have their own limits
  (100 per person, 20 from one owner, 100 sent per hour) and no longer use up someone's 200 shared-album places.
- Admin › Activity: sharing actions have their own part of the log, so making and revoking links can't push out
  people's sign-in changes; "password stored more strongly" now counts with people's own changes.
- Restoring a backup no longer brings back sharing that was taken away since: stopped shares, removed members,
  revoked or expired links and photos taken out of an album stay gone, and the sharing switches stay as they are now.
- Restoring a backup onto the same server keeps each shared album as it is now: who is in it, invited or joined, with
  which role, its links and its signed member list, so no one comes back joined or with a role taken back, and the
  devices don't refuse the album as an older copy. An album that changed since gets a new key at the owner's next
  unlock (docs/SHARING.md).
- Setting or replacing your account's post-quantum key on the server now takes proof that the device holds your
  account's key (or, to replace it, your password and second step), so a stolen session alone can't put in a key the
  phone's backup would seal new photos to. Apps of 2.15.0 and before can no longer set it; update them.
- Sharing: "Start a new list" (Account › Sharing) keeps the trusted keys and what was seen of each album from the
  copy that still opens, the server's or the device's; it starts empty only when neither opens.
- Choosing a longer time before unused devices are signed out no longer lets back in a device that was already signed
  out. An expired album link now makes the album's new key due at once.
- Sign-in: the address check before sign-in is limited per source (300 per 15 minutes, so many people behind one
  address still sign in; `AUTH_PARAMS_PER_SOURCE` changes it), passkey sign-in can no longer be blocked by
  filling the server's open challenges, and a browser signed out from another device can't stay a known one.
- Tailnet with your own name: updating now rebuilds Caddy (`docker compose up -d --build`, docs/TAILNET.md).
- Changing your password in the browser now also gives you a new recovery key, shown before the change is saved; the
  old recovery key stops working, also one someone else made (docs/CRYPTO.md, docs/THREAT_MODEL.md).
- Accounts whose password is stored with weaker settings than new accounts get have them raised at the next sign-in
  with the password, on the web and on Android; nothing changes for the person (docs/CRYPTO.md).
- Web: a reload now asks for the password again, unless you switch on "Stay unlocked when this tab reloads" under
  Account › Reload (this browser only). It is off after the update also if a reload kept you unlocked before; what the
  browser had kept for that is deleted (docs/CRYPTO.md §6).
- Post-quantum for the rest: the Android app's passkey step through the browser now seals the passkey's secret to a
  one-time X-Wing key (an app or server from before still uses the older key until both are updated), and photos an
  earlier version's backup sealed on a phone that is no longer used are sealed again with X-Wing by any unlocked web
  or Android app of the account, once they are 90 days old (docs/CRYPTO.md, docs/THREAT_MODEL.md).
- Android: photos the phone's background backup sealed with X-Wing are moved under your master key when the app is
  unlocked on that phone, as its other uploads are, so the web can change them too (docs/CRYPTO.md).
- Update every Android app of your account (older phones too): photos are sealed again only while no signed-in
  Android app is older than this version, because apps before 2.15.0 can't open them. Sign out a phone you no longer
  use (Account › Devices) so it doesn't hold this back.
- Android: notifications never name a file any more, not even once the phone is unlocked: the backup and upload
  progress shows how far and how fast, and a stopped backup points to the Backup screen for the reason. On the
  lock screen they still show nothing at all; where Android redacts, only "Cipherfilm".
- Web: changes (a date, a place, a crop, the archive or the locked folder) are no longer written into a photo whose
  key is only sealed to the account's public key, as the Android app already refused: anyone with that key could have
  added it. Change such a photo on the device that uploaded it (docs/THREAT_MODEL.md).
- Post-quantum only: nothing is sealed with X25519 alone any more. The Android background backup and search
  indexer pause, and say why, until the phone has the account's post-quantum key (open the app once) and the server
  takes it; the server refuses new photos and index entries sealed the old way, so Android apps before 2.15.0 must be
  updated to back up. New accounts get their post-quantum key at once. Photos sealed before still open
  (docs/CRYPTO.md, docs/THREAT_MODEL.md).
- Android: search no longer writes index entries sealed the old way when the server reports another account id.
- Command-line tool: TLS 1.3 only, with the post-quantum key exchange first (docs/TOOLS.md).
- The passkey step through the browser keeps its older one-time key for 2.15.0 apps and servers in this release
  only; the next release removes it.
- `cipherfilm-decrypt`: an output folder inside the data folder is refused, folder links inside it are never
  followed, and no file already there is replaced, also not through a Windows short name (docs/TOOLS.md).
- Web and Android: photos a server could add itself can no longer fill the list of metadata versions a device
  remembers, and a device always records its own edits, so a later edit can't be undone that way (docs/THREAT_MODEL.md).
- Web: browser notifications no longer show the device, time or person of a notice, only to open Cipherfilm, since
  a locked screen may show them; the details stay in the bell.
- Web: a passkey the Android app has made through the server's /passkey page is saved under the name "Cipherfilm",
  never one from the link, only for an account id of the server's form, and the page warns before it saves one.
- More automatic checks of the code: CodeQL now also reads the Android app's native Kotlin code, the Go tests run
  with the race detector, every change is checked for known vulnerabilities in the Go code's dependencies
  (govulncheck), and the parsers of the server and the command-line tools are fuzzed every week.
- Shared albums and links: a photo or video whose place or date you changed or removed never goes with its original
  file, also when you change it after sharing, since the file still holds the old value. Older videos that were
  never read for a place are asked about when places are left out. Photos an older app put into a shared album are
  offered on the album's screen instead of being added on their own (docs/SHARING.md §3.6).
- Sharing stops, with the reason under Account › Sharing, when your list of trusted keys is missing on the server or
  can't be read, instead of starting again from no one: signing in again on the same device, or on a new one for an
  account that shares, no longer lets the server treat everyone as met for the first time. "Start a new list" is
  there for a list that is really gone. A new account under the e-mail of someone you share with asks you to compare
  the safety code again, and the newest member list of each shared album is remembered with your account, so a new
  device also refuses an older one (docs/SHARING.md §2.6).
- A stolen session alone can no longer publish the first sharing key of an account that never shared, which people
  sharing with it would have trusted: the device must show it holds the account's private key, invisibly, at unlock
  (docs/SHARING.md §2.3).

## [2.15.0] - 2026-12-22

### Security
- Post-quantum protection for what the Android app writes without the master key: photos from the background backup
  and search index entries are now sealed with X-Wing (X25519 together with ML-KEM-768), so a copy of the server's
  data kept until quantum computers exist can't open them. Photos, metadata and everything else were already
  protected by symmetric cryptography alone. The phone also wraps its earlier background-backup photos again under
  the master key, and the indexing phone seals its earlier index entries again (docs/CRYPTO.md, docs/THREAT_MODEL.md).
  Update the server first: the app writes the new format only to a server that knows it, and every device and
  command-line tool of an account needs this version to open such photos.
- Android: when Android can't check a server and a passkey prompt would continue in the browser, the app now asks
  every time and never remembers the answer; tailnet `*.ts.net` names count as public for this, because Funnel can
  put them on the internet.
- Android: nothing is encrypted any more with a key that locking the app has already cleared (edits, metadata, the
  people list, custom reviews). Before, a change still on its way when the app locked could be saved under an empty
  key.
- Android: auto-lock waits at most 10 minutes for an upload started in the app. Logs no longer name photo files.
- Web: the key that lets a tab reload without the password is now kept per tab, written only when the tab is left,
  and cleaned up after tabs that were closed while unlocked. A video key handed back after a lock is dropped.
- Web: the passkey page warns on every sign-in confirmation from the app that it can sign the app in.
- Server: devices signed out for being unused are no longer remembered as known browsers; signing out devices,
  disabling an account and the console's sign-out forget them too.
- Server: a password change, a new recovery key and deleting the account check two-step sign-in again when they
  are stored, so turning it on meanwhile can't be skipped. A new sign-in passkey must be finished with the second step
  it began with. A password change from another device than the one that made the recovery key shows the
  recovery-key notice again.
- Server: wrong passkey answers no longer block a right one from the same address; the rate limiters keyed by address
  have a size bound and drop their oldest entries when full. The passkey origin takes a port only from `PUBLIC_HOSTS`:
  a server reached on a port other than 443 must list the name with its port there, and the server warns at start
  when `PUBLIC_HOSTS` is not set.
- `cipherfilm-decrypt` opens a backup's database read-only and without trusting anything in it.
- Release builds use the newest Go 1.27 patch release.

## [2.14.1] - 2026-12-22

### Fixed
- Android: the photo grid no longer jumps back and forth between two places by itself. It happened after scrolling, when
  the cards above the photos ("On this day", "Your reviews", "Your years") appeared or new photos came in, and went on
  until the grid was scrolled away.

## [2.14.0] - 2026-12-22

### Added
- `cipherfilm export`: your library from a running server into a folder on your computer, every file verified and
  decrypted there (`Library/<year>/<year-month>/`, albums as links; trash and locked folder by choice). Run it again
  and only what is new is downloaded; a stopped download continues. See docs/TOOLS.md.

### Removed
- The Mac app is discontinued: it gets no more updates and is no longer part of releases. Use the web app on the Mac,
  and the command-line tools for big imports and exports. Installed Mac apps keep working with password sign-in until
  a later server change breaks them; their passkey steps through the server's `/passkey` page stop working now (the
  page no longer answers the Mac app's `cipherfilm-mac://` address, which any other app on a Mac could claim).
- The public demo and the read-only demo accounts (`DEMO_ACCOUNTS`, `DEMO_LOGIN`) are gone: the server, the web
  and Android apps, `deploy/demo` and the docs no longer carry them. A server that still sets these variables
  ignores them. Android's Share Cipherfilm (GitHub build) now shares the GitHub page.
  **Before updating:** on a server that used `DEMO_ACCOUNTS`, those accounts become ordinary full accounts. If their
  password was published, delete or disable them first (`cipherfilm delete-user EMAIL` or `disable-user EMAIL`).

### Fixed
- Android: scrolling far down a large library no longer makes the photo grid flicker and stop showing its pictures.
  Thumbnails are now kept in ordinary memory instead of one graphics buffer each.

### Changed
- Account (web and Android) is tidier: settings grouped under headings (Photos, Security, then on Android This phone
  and Help and about), deleting the account last. The device list under storage is gone: Devices now shows when each
  device last uploaded, and the warning when a phone stopped backing up.
- Docs: README and docs/SELF-HOSTING.md describe sign-in passkeys (2.13.0) next to the passkeys of
  two-step sign-in.
- The command-line uploader is now `cipherfilm import`, part of one tool `cipherfilm` for macOS, Linux and Windows.
  **Renamed release files:** `cipherfilm-<os>-<arch>` replaces `cipherfilm-upload-darwin-arm64` / `-amd64` (a copy
  renamed to `cipherfilm-upload` still works as before). It now asks for the code of two-step sign-in, signs out at
  the end (shown as "cipherfilm CLI" under Devices), and makes thumbnails on Linux and Windows too.
- `cipherfilm-decrypt` names a file `_CON`, `_NUL.jpg` and so on instead of a Windows device name.

### Security
- The server tells its version only to signed-in devices: the setup status no longer names it, and the sign-in
  screen no longer shows it (Account still does).
- Server image built with Go 1.27.5 (fixes in net/http and mime: CVE-2026-97044, -97047, -97048, -97049, -97050,
  -97053) and BusyBox 1.37.0-r35 (CVE-2026-38753, -38754, -38755, -124747).
- Updated: golang.org/x/crypto 0.61.0 and modernc.org/sqlite 1.64.0 (server and tools), Expo 58.1.3 patch releases
  on Android.
- Account recovery of an account with two-step sign-in now also asks for the second step (a code, a recovery code
  or a passkey) before it replaces the password and recovery key, and it shows in the activity log.
- Android: when Android's own passkey dialog can't check a server, unlocking or signing in with a passkey asks
  before it continues in the browser, every time, and says that the server's page then sees the key that opens the
  library. A plain second step still goes to the browser as before.
- Android only changes an item (edits, folders, archive, locked folder) when it can tell the item is the person's
  own: made by this phone, or wrapped with the master key. Background backups of another phone can be changed on
  that phone or on the web.
- Removing a sign-in passkey signs out the devices it signed in (from this version on; sign out older ones under
  Account › Devices). Signing out other devices also ends their "known device" standing at sign-in.
- Codes for changes on a signed-in device are counted per device (with a daily ceiling per account), so wrong codes
  elsewhere don't block them. Notices about an unfinished sign-in, model downloads, unfinished uploads and passkey
  sign-in challenges are counted more carefully.
- The record of metadata versions already seen (web and Android) is now kept under a name derived from the
  account's public key and merged between browser tabs. Android also checks album ids before use, keeps a lock that
  falls due during an unlock, and forgets looked-up trip places when it locks.
- `cipherfilm export` and `cipherfilm-decrypt`: file names lose bidi and invisible characters, files and folders are
  private to you (0600/0700), the export keeps a memory bound, and items sealed only to the public key keep only a
  photo or video extension (anything else gets `.bin`).
- Release images (QEMU, SBOM generator) are pinned by digest.

## [2.13.0] - 2026-12-14

### Changed
- Passkey sign-in is now its own list, apart from two-step sign-in (web, Android, Mac): Account › Sign in with
  passkey (Mac: Settings › Security). A sign-in passkey signs in and unlocks without the password or a code; it never
  counts as a second step, and a two-step passkey never signs in alone. Adding one needs the password and, while
  two-step sign-in is on, a second step too; it is made and then confirmed once more, and stored only when it can
  unlock. 2.12.0's passkeys with unlock turned on are moved over and keep working (they stay a second step as well).
  A password change or a recovery keeps the sign-in passkeys. The sign-in button now reads "Sign in with passkey",
  with a fingerprint, and the unlock screen's passkey button sits under an "or" line at full width like it. Apps of
  2.12.0 are told to update when they try to turn unlock on. Needs the server of this
  release.

## [2.12.0] - 2026-12-10

### Added
- Passkey unlock on the web, Android and the Mac: a passkey can sign in and open the library on its own, without the
  e-mail, the password or a code, when its password manager or device supports it (the WebAuthn PRF extension, which
  the passkey managers of recent phones and computers have). Off until
  turned on per passkey under Two-step sign-in, after the password; the master key is wrapped with a secret only the
  passkey can produce, on the device. On the web and the Mac (and Android for a server on a private network) the
  server's own page asks for that secret, so there the server is trusted as for the web app; with Android's own passkey
  dialog the server can't open the copy (docs/THREAT_MODEL.md). Anyone who can use such a
  passkey can open the photos; with a synced passkey that includes every device of that account, which the apps say
  where it is turned on. A passkey without the extension stays a second step only. The password and recovery key keep
  working; changing the password or recovering the account turns every passkey's unlock off, and turning it on is
  announced on the account's other devices. The admin overview counts passkeys that unlock. Needs the server of this
  release.

### Security
- Server image: Go 1.27.4 (CVE-2026-97054, a denial of service in Go's HTTP/1 server with oversized requests) and
  busybox 1.37.0-r32 (CVE-2026-140044; the image runs no busybox web server, so it was not reachable).
- Android app dependencies brought up to fixed releases: cross-spawn, ws, minimatch and terser (build tools only; none
  of them ship in the app).

### Changed
- Dependency updates for the web app, the Android app, the server, the decrypt and upload tools, the build actions,
  the end-to-end test stack and the Caddy images.

### Fixed
- Web: a screen reader named the year review card ("Your years", shown from December) differently from what it
  shows; it now reads the shown text and the number of photos.
- End-to-end tests: from December the year review card ("Your years") is shown above the timeline and was counted as
  a photo; the tests now count only the library's own tiles. The weekly check against the newest Android version also
  installs that version's platform under either of its names.

## [2.11.1] - 2026-11-21

### Fixed
- Mac: signing in with a passkey (two-step sign-in) closed the app: the browser's answer came back on a background
  thread, which Swift's checks stop. The same could happen with macOS notifications (a new sign-in) and the menu bar
  icon; all three now run where macOS calls them.
- Mac: after an update macOS may ask before handing a stored WebDAV password or the fingerprint key to the new build;
  that question froze the window until it was answered. The keychain is now read off the main thread.
- Mac: the Import and Export icons in Settings were taller than the others and sat on half a point, so they moved a
  little when the window changed; they now match the rest.

## [2.11.0] - 2026-11-21

### Added
- Custom reviews on the web, Android and the Mac: save a search ("dogs", "Anna in Zürich", "beach 2019") and it plays
  as a story like the year in review, daily, weekly or monthly, with 6, 12, 20 or 30 photos, and other photos each
  time (those not shown lately first, spread over the months). Made in Account › Memories › Custom reviews (Mac:
  Settings › General › Memories); due ones show in "Your reviews" above "Your years"; on Android optionally with a
  notification that doesn't say what the review is about. Shared by the person's devices in one document encrypted
  with their master key: the server never learns the searches, the names or which photos were shown
  (docs/MEMORIES.md). The Android app from Google Play doesn't show reviews of explicit search words. Needs the server
  of this release (an older one says so in the menu).
- Android (Play build only): Account › About › "Rate Cipherfilm" opens the app's page in the Play Store. No rating
  prompt and no review library; the GitHub build has no such entry.

## [2.10.1] - 2026-11-19

### Changed
- Mac: the status card (sidebar and menu bar) shows how much goes up and how fast: uploads ("3 of 10", MB of MB, MB/s),
  WebDAV imports (which folder, files and MB done, MB/s; a click opens Settings › Import) and watched folders (the
  current file, MB of MB, MB/s). WebDAV imports weren't on the card before.

### Fixed
- Mac: the two switches under Settings › General › Lock didn't move when clicked (the choice was saved, but the
  switch kept showing the old state).

## [2.10.0] - 2026-11-19

### Added
- Mac: Settings › General › "Stay unlocked while an import or export runs" (off by default). A long WebDAV import or
  export no longer stops when the screen turns off or locks: the library locks once the work is done, and the Mac
  stays awake until then. Closing the lid or choosing Sleep still locks at once.

## [2.9.0] - 2026-11-19

### Upgrade notes
- Android: after the update the short introduction is shown once on every phone (also to people who use the app
  already); Skip ends it at once.

### Added
- Android: an eye in every password field shows what was typed, and hides it again (sign-in, unlock, Locked folder,
  two-step sign-in, deleting the account). Screen readers hear "Show password" / "Hide password".
- Android: Back on Photos, Search, Albums or Map asks before it closes the app, and says when uploads are still running
  (they go on after closing). The question can be turned off in Account.
- Android: a short introduction (four pages: encryption and the recovery key, backup and upload, search, locking),
  shown once on a phone the first time the library opens, and again from Account › How Cipherfilm works.
- Android: "How search works" on the Search screen and when nothing was found: what the search box understands
  (things in photos, people, places, dates, kinds, text in photos, combining them, similar photos).
- Android: Account › Share Cipherfilm (a link to the app through the share sheet, which can also copy it; the Play
  build shares its store listing, the GitHub build the website) and Account › Suggest an idea (the idea form in the
  browser, nothing about the phone is sent).

### Changed
- Android, web and Mac: a year in review now plays as a story: one picture at a time across the whole screen, with
  bars on top that fill as it plays. The cover, then each month (a month's photos one after the other), the longest
  trips after the month they start in, the place with the most photos, the people seen most, and "That was {year}"
  at the end with Watch again and All highlights (the page with everything, as before). Tap on the right for the
  next, on the left for the one before, hold to pause, swipe down (Android) or Esc (web, Mac) to close; arrow keys and
  Space on the web and the Mac. With reduced motion or a screen reader it doesn't play on its own and shows Back and
  Next. It waits while the app is in the background or a photo is open on top.
- Mac: ONNX Runtime (which runs the search, face and text models on the Mac) now comes from Microsoft's official NuGet
  package `Microsoft.ML.OnnxRuntime` instead of the macOS release on GitHub: Microsoft took
  github.com/microsoft/onnxruntime offline on 2026-11-17/18, without a statement so far. Same version, 1.31.1, and the
  same C API (the headers are identical); the library is Microsoft's own build in that package, published on
  2026-10-28. The build checks the package's SHA-256 and Microsoft's Apple Developer ID signature (team UBF8T346G9) on
  the library. Android was not affected (it gets ONNX Runtime from Maven Central).
- Dependency updates: the Android app (14 updates), the web app (3), the upload tool (3) and the end-to-end tests.

### Fixed
- Mac: the app could freeze for good and had to be force quit, for example after signing out and signing in to another
  account. Writing the library list to the cache took a lock the same code already held, so it waited on itself
  (since 2.8.0). It no longer does, the lock can't hang this way any more, and a test catches it.
- Android, web and Mac: naming or renaming a person no longer flickers (the old name, or for someone named for the
  first time "no photos", showed until the faces were grouped again); the new name shows at once.
- Mac: builds again with Xcode 26 (face points and two expressions split up so the compiler type-checks them in
  time); the places speed test allows a slow CI runner.

## [2.8.0] - 2026-11-17

### Upgrade notes
- After a restore, invites made from a session no longer work (every session ends at a restore, and such an invite
  ends with its session). Invites made on the server console are not affected.
- A server published on a port other than 443 must list that port in `PUBLIC_HOSTS` (`photos.example.com:8443`), or
  passkeys stop working there.
- Notices about a change to two-step sign-in (and the new recovery key notice) are now dismissed per device:
  dismissing one on a device no longer removes it on the others.
- Tailnet domain overlay: Tailscale Serve now talks to Caddy with the PROXY protocol. Update
  `deploy/tailnet/compose.domain.yaml`, the Caddy files and the Serve configuration
  (`deploy/tailnet/tailscale/serve-domain*.json`) together, then `docker compose up -d --build` (docs/TAILNET.md).

### Added
- Mac: import from WebDAV folders (Settings › Import). Any WebDAV folder (https; http only for this Mac or a home
  network, with a warning) imported once or kept importing every 15 minutes to a day; several folders; Test Connection.
  Flat folders only, subfolders are left alone. Files are streamed with Range requests through the usual encryption
  into the timeline, without a copy of the folder on the Mac (only photos over 48 MB, or a server without Range
  requests, go through a temporary file that is deleted right away); three files at a time; an interrupted import goes
  on where it stopped and never uploads a file twice, and files already in the library are skipped. Capture time,
  place, camera, original name and thumbnails as for a local file (the server's modification time when a file has no
  date). Progress, pause, retry; stops at lock, sleep and sign-out. The password is kept in the keychain for this app
  only and deleted at sign-out.
- Mac WebDAV import: temporary copies (photos over 48 MB, or servers that send no parts of files) stay within a disk
  budget (4 GB or a tenth of the free space) and always leave 2 GB free; large files then take turns, one always
  goes through, streamed files are unaffected.
- Unused devices are signed out (web, Android, Mac, under Devices): choose "Sign out devices not used for" 7, 14 or 30
  days (30 as before). A device unused for longer is now signed out as if from another device, so it deletes what it
  keeps of the library when it comes back, also with the 30 days. "Sign out unused devices now" shows how many devices
  that is and, after asking, ends them at once; never this one. Not for the public demo.
- The storage overview's last upload per device for devices signed in before the server recorded it: Android and the
  Mac report the newest upload they know once per session (Android from the items it uploaded itself, the Mac from
  its watched folders). The server keeps it only while it has none for that session, and within the last year.
- Storage and backup overview: Admin › Storage (web, Android, Mac) shows the server's total and free disk space and,
  per account, use against the limit split into photos, videos, other files, thumbnails and previews and search data,
  the number of items, and per signed-in device when it last uploaded, with a warning when a phone in use seems to have
  stopped backing up for more than 7 days. Everyone sees the same for their own account under Account. Only sizes,
  counts, device labels and times; the server now also keeps the time of each device's newest upload
  (docs/THREAT_MODEL.md). A public demo account's devices are never listed.
- Trips: photos taken more than 80 km from home on consecutive days are suggested as trips under Albums on the web,
  Android and Mac ("Rome, May 2026"; countries and months in German on a German phone). A trip opens like an album,
  and "Save as album" keeps it as an ordinary encrypted album. Worked out on the device from the decrypted dates and
  places; nothing about a trip reaches the server unless it is saved.
- Year recaps: "Your years" under On this day opens a year in review with the number of photos and videos, the places
  and named people seen most, the year's trips and a few photos of every month (favorites first). Every earlier year,
  and the current one from December. Both follow the Memories setting.
- Archive (web, Android, Mac): select photos or videos and choose Archive to take them out of the timeline and On this
  day without deleting them; they stay in search, albums, people, the map and favorites. The Archive view lists them,
  Unarchive brings them back.
- Locked folder (web, Android, Mac): "Move to locked folder" hides photos and videos everywhere else (timeline, albums,
  search, people, map, On this day, duplicates, Free up space, trash). The folder asks every time it opens, also while
  the app is unlocked: the password on the web, the fingerprint (or the phone's screen lock, or the password) on
  Android, Touch ID or the password on the Mac. Its pictures are never kept in a cache on disk and leave memory when
  the folder closes. Albums keep such items but don't show or count them.
- Whether an item is archived or locked is written inside its encrypted metadata (as a new metadata version), so the
  server is never told which items are in which folder; it can still infer some of it from which items are opened
  or fetched again (docs/THREAT_MODEL.md, docs/EDITING.md, docs/CRYPTO.md). Older app versions don't know
  the folders and show such items as usual: update every app before using the locked folder.
- Combined search on the web, Android and Mac: one query mixes filters and content, such as "dog beach May 2025 Anna
  Rome" or "Hund Strand 2025 Anna Rom". Names of people, years, months (English and German), date ranges ("2019–2021",
  "since 2020", "May to July 2025"), places where photos were taken, favorites, videos and screenshots become
  filters, shown as chips that can be removed; the words left are searched for in the photos. Common German words are
  given to the image model in English. The same parser and the same test cases on every platform.
- Text in photos: the indexing device (Android or Mac) reads the text in photos with a small open model (about 10 MB,
  Latin script, downloaded only after you agree, like the other search models) and keeps it in the photo's encrypted
  index entry. Every app finds photos by that text, the web too without the model; a photo's details show what
  matched. Older photos are read in the background, a few at a time. Turn it off in the search settings.

### Changed
- Search by what is in a photo (web, Android, Mac) shows only the photos that really match: "city" gives the dozen city
  photos ("12 results") instead of the whole library ranked ("131 results"). The photos ranked below them wait under
  "More similar photos", one tap or click away; when nothing matches closely, the search says "No close matches" and
  shows the most similar photos at once. Filters (people, places, dates, favorites, videos, screenshots), names and
  text in photos stay exact. The same cut on all three, with numbers measured on real photos (docs/SEARCH.md "Close
  matches"); the explicit-content filter and the locked folder are unchanged.
- Mac: Settings laid out like the system's own settings windows: a toolbar of panes (General, Account, Security,
  Search & People, Import, Export, Notifications, Administration, About), each a compact form with right-aligned labels,
  the window sized to each pane instead of one long scrolling list. Every setting is still there; the last pane opens
  again.
- Docs match 2.8 (storage and backup overview, unused devices, archive and locked folder, trips and recaps, combined
  search and text in photos, the Mac's settings panes; README, self-hosting, search, threat model, Mac and Play texts).
- Thumbnails are fetched ahead from the whole library, whatever folder a photo is in (web, Android, Mac); locked ones
  are fetched and dropped, never kept. So which ones are fetched tells the server less about which photos are in the
  locked folder (docs/THREAT_MODEL.md says what it can still tell).
- Server: Account › Storage and Admin › Storage read counters the server keeps, so they stay quick for large libraries
  and don't slow other people down.
- Server: list pages read only their own rows, at most 2 per account and 3 across the server are built at a time, and
  other people's requests always find a free database connection while large libraries load.
- Server: album changes carry at most 2000 deletions at a time; beyond that the apps load the whole album list.
- Server: the activity log keeps the last 500 administrative entries however many entries people write about their own
  devices.
- Server: replacing a thumbnail or preview reserves its full size while it uploads; near the storage limit, one
  replacement per account runs at a time.
- Android: the app no longer declares location permissions. The map never reads where the phone is; a photo's or
  video's place comes from the file's own metadata, as before.
- Android: a photo over 200 MB whose date or place was changed is no longer shared or saved as the original by
  default; use Share original or Save original.
- Mac: swift-sodium is pinned by its commit, and the release build uses only the package versions in Package.resolved,
  so the released app always builds the tested libsodium.
- Release image: built with BuildKit's own Dockerfile frontend and a BuildKit daemon pinned by digest; the QEMU image
  is no longer taken from the Actions cache.
- CI: the Mac uploader is tested on every change; updates of the tools' BLAKE2b library are always reviewed by hand.
- Google Play promote only promotes a release tag on master with a published GitHub release.
- Demo server: the reviewer administrator is the only administrator, and the daily reset can put the reviewer
  accounts' roles back.
- Docs and privacy policy: the admin activity log and storage overview are described in full (people's own sign-in
  changes, device last use to the day), and so is what the server can tell about the locked folder from which items
  are fetched and what a WebDAV server can tell from the files the Mac skips; Android's permissions, Free up space and
  the lock screen are described as they are now.

### Security
- A password change, an account turned off by an admin and a recovery now count as signed out from another device:
  the other devices delete their copy of the library and keys instead of only asking to sign in again.
- Android: a phone signed out from another device deletes the key behind fingerprint unlock also when it learns it at
  the app's start or during a background backup (it was kept then); a session that simply ended takes that key too.
  The image editor's leftovers are deleted with the shared copies; the map's yes goes at sign-out.
- Mac: decrypted copies made for dragging out and Share… are deleted when the app quits and 15 minutes after they were
  made (they stayed until the next start, or an hour). Unlocking asks the server first, so a Mac signed out elsewhere
  never shows its cached library again; while locked it learns of such a sign-out within minutes, also with
  notifications off.
- Web: a session that ended while the page was closed deletes what the browser kept for it at the next visit.
- Server: deleting an account in the admin area or on the server console now signs its devices out on purpose, so they
  delete what they keep, as disabling it does.
- Server: an administrator's open invites are deleted when they are disabled or made a regular user; enabling or
  promoting them again no longer brings old invite links back.
- Server: an invite also ends when the session it was made from signs itself out, is pushed out by the limit on
  sessions, or reaches the end of its lifetime.
- Server: accounts whose second steps are passkeys alone can make new recovery codes.
- Server: an authenticator setup begun while two-step sign-in was on can no longer be finished after it was turned off
  (for example by removing the last passkey).
- Server: a passkey being added is refused if two-step sign-in was reset meanwhile, also by the server console.
- Making a new recovery key is told to your other devices (web, Android, Mac show it under the bell) and written to
  the activity log.
- Server: a notice about a change to two-step sign-in or a new recovery key is dismissed only on the device that
  dismisses it.
- Server: many sign-ins in a row no longer push out the devices that were signed in before them; a device already
  unused for too long goes first and deletes what it keeps.
- Server: a restore keeps the sign-outs owed to devices left unused, and the idle limit chosen after the backup.
- Server: one address can have at most four sign-in or recovery checks from new browsers at once.
- Server: password checks for account changes are counted per session, so another session of your account can no
  longer block your own password change.
- Server: the session cookie is kept for the session's whole lifetime, so a device signed out after a long time unused
  is still told to delete what it keeps.
- Server: with `PUBLIC_HOSTS` set, passkeys are accepted only from `https://<name>` (or `name:port` if you list the
  port in `PUBLIC_HOSTS`).
- Server: a damaged secret file stops the server from starting instead of being silently replaced.
- Tailnet with your own domain: sign-in limits are kept per tailnet device again (Tailscale Serve passes each device's
  address to Caddy). Rebuild Caddy after updating.
- A change to a photo's details, a move to the archive or the locked folder, or an added location no longer writes
  over a change made meanwhile on another device. The app loads the item again and moves it from its current details,
  or asks you to open it again.
- The apps keep remembering which version of each photo's details they have seen when you lock or the server ends your
  session, however many photos you have. Only signing out, deleting your account or leaving the server forgets it. The
  Mac app now checks these versions like the web and Android apps.
- A photo whose details the server sent in an older form than your device has seen now stays in the locked folder
  until its current details arrive. It isn't shown elsewhere, kept on the device, or changed.
- Admin › Storage shows other people's devices only with the day they were last used, no longer the time (web,
  Android, Mac).
- Web: video keys and downloads held by the browser's Service Worker belong to the tab that unlocked the library;
  another tab gets nothing from them, and they go when that tab closes or after a few idle minutes. A download link
  works once.
- Web: copied recovery keys, recovery codes, authenticator setup keys and invite links are cleared from the clipboard
  after a minute. Mac: invite links too. Android: a copied authenticator key or recovery codes are reliably removed
  after a minute.
- Android and Mac: a passkey used through the browser counts only when its answer was made for the server the app is
  connected to and for this request.
- Android: Free up space and background search match a phone's file only to items this phone uploaded or that were
  made with your account's key (the Upload button, the web, the Mac), never to items added with only the account's
  public key.
- Android: backup and upload progress no longer shows file names on the lock screen.
- Android: the map loads tiles, fonts and icons only from the map server named before it is turned on, and its image
  cache is cleared at lock, sign-out and map off also when no map was opened since the app started.
- Android: the photo viewer opened from the locked folder closes when the folder does, and locking closes the photo
  editor at once, also with unsaved changes.
- Android: after being signed out from another device in the background, the next start removes the rest of the
  account's settings on the phone.
- Mac: a WebDAV folder over plain http must really be on this Mac or the home network. Its name is looked up before
  the password or any file is sent, and numbers written in unusual ways are no longer taken for local names.
- Mac: WebDAV answers are read only as far as what was asked for. A server that sends more, or announces a huge folder
  listing, is refused instead of filling memory or the disk.
- Mac: the WebDAV import reads files the locked folder already has like new ones and then drops them, so the WebDAV
  server can't tell what the locked folder holds. Test Connection no longer counts them.
- Mac: after a lock or sign-out, work that was still running (search indexing, trips, place names, thumbnails, the
  export, the WebDAV import) keeps nothing and writes nothing back.
- Mac: a session that ended while the app was closed also clears the dropped-file copies and an interrupted WebDAV
  import's temporary files at the next start.
- Mac: the export never writes an item that was moved to the locked folder while it ran. Without "Keep up to date",
  copies of newly locked items are deleted right away.
- Mac: the locked folder asks again when a password or fingerprint check finishes after you left it.
- Uploader: the password is taken out of the environment also when it comes from a file.

### Fixed
- Device lists under storage and backup are folded to this device, stuck backups and recent uploaders, with
  "Show more devices" for the rest (Android, web, Mac).
- Android: German texts in the archive, locked folder and editing screens use the formal form throughout; a trip shows
  its dates without a confusing day count, and a year recap says "days with photos".
- Year recap: a month whose photos are from only a few days shows up to four of them, not one per day.
- Report a problem: the server's version is filled in only when it is a plain release number (on the web, Android and
  the Mac).
- Web: an item whose size and segment count don't match is shown as unreadable instead of downloading as an empty
  file.
- Web: deleting locked items found in the trash asks first.
- Web: an authenticator setup too long for a QR code shows the key to type in instead of an error. Android: the
  authenticator QR code is shown only when it matches the key on screen; the key and recovery codes can only be copied
  with the Copy button. Mac: the two-step setup's QR code shows only an authenticator address.
- A copy of a photo whose date or place you changed no longer keeps an embedded second picture from the original file
  (web, Android).
- Mac: odd numbers from a WebDAV listing, the storage overview, the device list or the admin panes no longer end the
  app.
- Mac: a photo's GPS is kept only when it is a real place. A file with broken GPS details no longer ends the app.
- Mac: a photo dragged and released inside the window is no longer uploaded again as a new item.
- Mac: the last upload time this Mac reports is its own note of it.
- Decrypt tool: two items whose names differ only in a way a Mac or Windows disk ignores (for example "ſ" and "s") are
  restored as two files instead of one replacing the other.
- Mac (fotocrypt.sh): a restore whose last step fails keeps the app stopped and can be finished safely, as
  `scripts/restore.sh` does.

## [2.7.3] - 2026-11-15

### Fixed
- Web: the search model's download shows as a bar with MB and percent wherever it was started (a search or
  Account › Search), also after the search box is emptied; it says when it's done, and what went wrong with a button
  to try again. Account › Search says "downloaded" only when the files are really in the browser (it said so from the
  moment of the yes), and offers "Download the model now" when they aren't.
- Web: an index change announced while the browser was fetching the index is fetched right after, instead of only with
  the next change.

## [2.7.2] - 2026-11-15

### Fixed
- Mac: search indexed nothing ("0 photos and videos indexed", yet "Up to date") after agreeing to the model
  download, after taking over the indexing from another device, or when search started before the library had
  loaded: a restart of the search emptied its list of photos. It keeps the list now and takes the app's library
  itself whenever its own is empty or out of date; photos another device already indexed aren't computed again.
- Web: the search settings no longer name the site the model comes from.

### Changed
- Docs match 2.7 (passkeys on Android for private servers, notices under a bell, demo roles, release process).

## [2.7.1] - 2026-11-12

(2.7.0 was tagged but never released: its release run stopped at a test. 2.7.1 is the same app.)

### Note
- Going back to an older server version is not supported once anyone has added a passkey: older servers don't know
  passkeys, so an account with only passkeys would sign in with the password alone there (docs/RELEASING.md).

### Added
- Web, Android, Mac: before the search models are downloaded, the app asks: what, how big, where from (the site
  where they are published, named in the privacy policy) and what that site sees. Turning search off deletes them;
  the settings show when they were downloaded.
- Two-step sign-in with a passkey: instead of a code from the authenticator app, confirm a new sign-in with a passkey
  from your password manager, phone or a security key (web; Android 14 and newer; Mac through your browser). Your
  password is still needed and still unlocks your photos. Add, rename and remove passkeys under Account › Two-step
  sign-in; a passkey alone can turn two-step sign-in on (with recovery codes, as for the app).
- Setting up the authenticator app takes one tap: "Add to authenticator app" (Android, and on phones in the browser)
  and "Open in Password Manager or Authenticator App" (Mac) hand the account to the app; the key can be copied (Android and
  Mac clear it from the clipboard after a minute), and the recovery codes copied or shared.
- Server: `/.well-known/assetlinks.json` lets the Android app use the server's passkeys; `ANDROID_APP_CERTS` and
  `ANDROID_APP_PACKAGES` name the apps (docs/SELF-HOSTING.md).
- Android and Mac: the admin area is in the apps too (Account › Administration on Android, Settings › Administration
  on the Mac): people and their usage, invites to share, storage limits, roles, disabling and deleting accounts,
  turning off someone's two-step sign-in, explicit search, the server's state and the activity log.
- Server: a ready-made private setup in your tailnet (Tailscale, your own name, Kopia backups, optional Portainer)
  in `deploy/tailnet`, the same one the project's own server runs; guide in docs/TAILNET.md.
- Android: Account › "Allow screenshots" lets this phone take screenshots and screen recordings of the app and show
  it in the recent apps. Off by default, so the app stays blocked as before; the change applies at once.
- Android and Mac: a new sign-in to your account (and the other security notices) also arrives as a notification
  while the app is closed or in the background, at most once each; on Android it never shows on the lock screen (the
  device and time appear once the phone is unlocked), whatever the phone's setting for notification content. No push service is used: the app asks your server itself (Android about every 15 minutes). On by
  default; Account › Security notifications (Android) and Settings › Security (Mac) turn it off. The web app can do
  the same while its tab is open in the background, if you turn it on under Account › Devices.
- Mac: when another device indexes your photos and some aren't indexed yet, Settings › Search & People and an empty
  search say how many, next to "Index on This Mac Instead" (for when that device stopped, for example because it waits
  for its OK to download the models after an update).

### Fixed
- Android: the location added afterwards from the phone's originals goes only into photos and videos this phone
  uploaded itself, never into items someone else added to the account under a key of their own.
- Server: one account's large library no longer slows other accounts' uploads; the storage check reads a counter
  instead of adding up the whole library each time.
- Android: locking or signing out closes every screen of the library, also the edit screen and screens further back
  (such as the map), not only the one on top.
- Android: release builds always block screenshots unless you allow them; only test builds made for the local test
  server react to the e2e screenshot switch.
- Two-step sign-in: "Add to authenticator app" (Android, web) and "Open in Password Manager or Authenticator App" (Mac) only
  open an `otpauth://totp/` address. Android uses a passkey only for the server it is set up with.
- Map: the apps load only https map styles with a plain host name, the hosts the question before the map stands for
  (the default map's fallback included). Mac: a photo's small map in its details loads
  after "Show Map" for that photo, not for every photo while the details column is open.
- Android and Mac: search models already on the device count as agreed only after their SHA-256 was checked, so a
  changed model asks again. Mac: the models and the tokenizer are loaded from exactly the checked bytes.
- Mac: locking or signing out also clears the export's and search's copy of the decrypted library; a video with a
  malformed box size no longer crashes the app while its place is read.
- Web and Android: every change of a photo's details (an edit, a new date or place) now carries a version, and the apps
  never go back to an older copy of the details the server might hand out (such a photo is never downloaded, shared or
  saved as the original by default). docs/THREAT_MODEL.md lists what this covers.
- Web and Android: a photo whose place you removed or changed (or whose date you changed) downloads, shares and saves
  with the place and date as you set them, also when it wasn't turned or cropped; "Download original", "Share
  original" and "Save original" still give the file as uploaded.
- Android: the library could stay behind its loading badge for minutes after unlocking (seen on the first unlock
  after an update) when photos changed on another device since the last visit; it now shows after 12 seconds at
  the latest.
- Android: several notices (new sign-ins) no longer stack up as large cards above the photos; they are listed
  behind the bell (see Changed).
- Android: the search index kept on the phone (both the standard and the explicit model's) was deleted with the
  cleanup of cached pictures after every library load, so search had to fetch and open the whole index again at each
  start. Both copies now stay; phones that lost them fetch them again once.
- Android: a language changed in Android's settings (the phone's, or the app's own from Android 13) applies as soon as
  you come back to the app, without restarting it; the open screens stay.
- Mac: videos with the iPhone's location key in a meta box inside udta (as ffmpeg writes it) uploaded without
  their place; the Mac app now reads it there too, like the web app and the upload tool.
- Server: replacing a thumbnail or preview reserves its room before anything is written to disk, and the storage
  check of one account no longer holds up uploads of the others.
- Server: a restore over the same server's data keeps storage limits (and the default one for new people) and
  explicit search as an administrator set them after the backup, like roles and disabled accounts.
- Server: after a restore (also onto a new machine) new sign-in notices get ids the devices haven't seen before, so
  the phones and the Mac announce them again instead of taking them for ones already shown.
- Server: a restore whose last step failed is marked in the data: the server doesn't start and a second restore or
  demo reset doesn't run until it is finished, so the replaced data in `.previous/` is never dropped.
- Server: `ANDROID_APP_CERTS`, `ANDROID_APP_PACKAGES` and `MAP_STYLE` set in `.env` now reach the app (compose.yaml
  didn't pass them on); `make prod-config` checks that every server setting does.
- Tailnet setup: Portainer's admin password now comes from a file named in `.env` (`PORTAINER_ADMIN_PASSWORD_FILE`),
  so a fresh Portainer can't be claimed by someone else; docs/TAILNET.md shows Tailscale access rules that keep
  Kopia's UI and Portainer to the owner's devices.

- With two-step sign-in on, changing the password, making a new recovery key and deleting the account also ask for
  a code, a recovery code or a passkey (older app versions show a message that they need updating for this).
- Your other devices now show a notice when an authenticator app or passkey is added or removed, new recovery codes
  are made or two-step sign-in is turned off.
- Server hardening for sign-in limits, notices and invites: unfinished-sign-in notices can't be postponed, old
  notices go after 90 days, invites stop working when the session or administrator that made them loses access, at
  most 50 signed-in devices per account, and per-tailnet-user limits behind Tailscale Serve (`TRUST_TAILSCALE_HEADERS`).
### Changed
- Apps: no other companies' names in what people read (map service, model download site, authenticator apps, phone
  makers, issue tracker); the privacy policy names the services. License credits stay.
- Server: on a demo server (DEMO_ACCOUNTS), other administrators can't delete, disable, promote, re-limit or reset
  two-step sign-in of the public demo account, so a reviewer's account may be an administrator.
- Android: notifications behind a bell next to Account, with a badge for unread ones and a list to remove them, instead of
  the banner over the photos. An administrator's reset notice goes away by itself once two-step sign-in is on again.
- Android: passkeys work with servers only on a private network (Tailscale, a home LAN): the app uses the server's
  `/passkey` page in the browser there, as the Mac app does, and a passkey error says what to do instead of showing the
  system's message.
- Android: the map opens on the region with the most photos, like the web and the Mac.
- Android: dialogs with a field stay above the keyboard; Enter continues in the password dialog; the editor asks before
  discarding changes and shows the place suggestions above the keyboard; storage limits keep their decimals; device
  names are translated and include the maker; no brand names of other apps or phone makers in the texts; clearer
  German for two-step sign-in, uptime and the invite field.
- Web: security notices (a new sign-in, changes to two-step sign-in) are listed under a bell next to the account
  button, with a count of the unread ones, instead of a banner above the library; each can be removed, or all at once.
- Web: the passkey page for the apps also serves the Android app (for servers it can't reach from the internet) and
  always shows a "Back to the app" button.
- Web: texts name no third-party apps ("an authenticator app or password manager").
- Web, admin: storage limits show one decimal and accept decimals, so saving one unchanged keeps it exactly; the
  server's uptime says "1 hour", not "1 hours"; the backup hint names the `cipherfilm backup-report` command.
- Mac: security notices no longer appear as a banner over the library. They collect behind a bell in the toolbar
  (next to Lock) with a badge for new ones; the list says what happened, on which device and when, leads to Review
  Devices or Two-Step Sign-In, and each notice (or all with Remove All) can be removed. macOS notifications stay.
- Mac: the texts no longer name other companies' apps (password managers, authenticator apps).
- Mac admin: storage limits keep their decimals in the editor (21.5 GB no longer shows as 21 and shrinks on save),
  the invite field asks for the invited person's e-mail address, the uptime says "1 hour" and "1 day", and the
  backup hint names `cipherfilm backup-report`.
- Web: adding a passkey opens the browser's dialog right after the name and password, without a second button
  (it comes back only when the browser wants a tap of its own or the dialog was cancelled).
- Web and Mac: the map opens on the region with the most photos (at region level, never street level), with those
  photos in the panel beside it, instead of on the whole world. The tile server sees that region.
- Search uses one open model for everyone, in every app and build: LAION's CLIP ViT-B/32 (MIT), the model explicit
  search already used. MobileCLIP S2, the standard model until now, is gone: its license only allows research use.
  Accounts that used explicit search keep their index; for all others the indexing device (also a phone from Google
  Play) builds the index once with the new model, keeping the faces and names of people, and search by content finds
  more photos as it goes. The new model is a bigger download (about 650 MB on the indexing device, 258 MB on a device
  that only searches and in the browser), and you're asked before it. Older apps need the update to keep searching.
- Search leaves out photos and words it takes for explicit content. Where an admin allows explicit search, the person
  can turn that off for their account (web, Mac, Android from GitHub; never in the Google Play app). Switching no
  longer downloads another model or indexes the library again.
- Duplicates and similar photos (web and Android) say what was checked: all photos and videos for exact copies, and
  for similar photos whether search is off (with a button to turn it on on Android), or how many photos are indexed.
- Exact duplicates are also found under other names ("IMG_1.jpg" and "IMG_1 (1).jpg", or the same photo from two
  devices): new uploads from every app store a fingerprint of the original in their encrypted metadata, and older
  ones match by size and capture time.
- The map no longer shows a bar with the number of photos: "Photos in this area" is a small button on the map (web)
  or in the top bar (Android); the Mac shows it only while the list isn't open.
- Albums update incrementally on every platform: after the first load, a change fetches only the albums that changed
  and which were deleted (`GET /api/albums?since=`), not every album again.
- Two-step sign-in: turn on codes from an authenticator app under Account (web, Android, Mac); a new sign-in then
  asks for a code or one of ten one-time recovery codes. Unlocking a device that is already signed in doesn't. An
  admin can turn it off for someone who lost their phone (Admin › Users, or `reset-2fa` on the server).
- Devices under Account on Android and the Mac too (the web had it): see where you're signed in and sign out one or
  all other devices. Your other devices show a notice when a new one signs in, when an admin turned off two-step
  sign-in, and, with two-step sign-in on, when your password was used for a sign-in that wasn't finished.
- "On this day": above Photos, the web, Android and Mac apps show a card for each earlier year with photos from
  around today's date. Worked out on the device; the server learns nothing. Turn it off in Account (Settings on Mac).
- Web and Android: "Duplicates and similar photos" finds photos uploaded more than once and bursts of nearly the same
  shot, on your device, suggests which to keep and moves the rest to the trash (restorable for 30 days).
- Editing on the web and Android: turn photos, crop them (free or in common shapes), and change when and where a photo
  or video was taken (search a town, or pick the spot on the map). The original is never changed; downloads, shares and
  saves give the edited photo with its date and place, the original stays one click away, and "Revert to original"
  brings everything back. The Mac shows edits made elsewhere.
- Server: `PUT /api/items/{id}/replace/thumb` and `/replace/preview` store the new encrypted pictures of an edited
  photo (owner only, counted toward the storage limit; refused for the public demo).

## [2.6.1] - 2026-11-10

Photos and videos keep where they were taken, however they are uploaded, and what arrived without it gets it.

### Fixed
- Android: photos added with the Upload button arrived without their location (Android's photo picker hands out
  copies without it), so they never showed on the map. The app now reads the original, asking first for "where photos
  were taken" (Android grants it without a dialog), and keeps the photo's real file name instead of its number.
- Android: photos backed up without that permission arrived without their location. While the map is on, photos and
  videos this phone uploaded without their location get it from the original still on the phone, once the
  permission is there (the map asks for it once).
- Videos got no location in any app. The web, Android and Mac apps and the upload tool now read it from the video
  (udta/©xyz as Android and most cameras write it, and the iPhone's location key), and with the map on the web app
  adds it to videos uploaded before, reading only the video's header boxes from the encrypted original.
- Android: a single photo on the map showed an empty circle instead of its picture.
- Android: EXIF is read through the file itself, so HEIC photos keep their date and place too.

### Added
- Server: `PUT /api/items/{id}/meta` lets an app replace a finished item's encrypted details (for the location added
  afterwards). The server can't read them, as at upload; the change reaches the other devices like any other, and the
  public demo refuses it.

## [2.6.0] - 2026-11-09

Your photos on a map, in every app: where they were taken, found by place, with the locations end-to-end encrypted.

### Added
- Map: photos where they were taken, as clustered thumbnails on a world map, in the web, Android and Mac apps. A
  cluster opens closer; the panel beside (or below) the map lists the photos in view and follows every zoom and move,
  titled with what their places share ("Zürich, Switzerland"; "France, Switzerland and 3 more").
- A photo's details show the place's name and, with the map on, a small map of its spot at district level; with the
  map off they offer "Show on the map".
- Search by place: "zurich", "Zürich", "switzerland", "japan", "new york". On Android countries are in the app's
  language ("Zürich, Schweiz") and found by either name.
- Everything about locations happens on the device: the coordinates stay end-to-end encrypted, and place names come
  from a GeoNames file bundled with the apps (every place with at least 1,000 inhabitants, a big city counting as far
  as it reaches, so the Eiffel Tower is in Paris).
- The map is off until each person turns it on, after a short explanation of what the map server sees; Account › Map
  (Settings › General › Map on the Mac) turns it off again. If the server later names another map server, every device
  asks again. The base map is OpenFreeMap (VersaTiles as fallback), which
  sees the device's IP address and the map areas viewed, never a photo or its coordinates; the map opens on the whole
  world and never moves to the photos by itself.
- `MAP_STYLE` on the server: your own map server's styles, or `off` for no map (place names and place search keep
  working). docs/MAP.md explains setting up your own map tiles.

### Changed
- The place-name file goes out gzip-compressed (2.2 MB instead of 3.8 MB on first use).

### Security
- Web, Android and Mac take an item's kind (photo, video) from its encrypted metadata, no longer from the server's
  plain field, so a malicious server can't route a photo's bytes to the video player or the image decoder.
- Web: a tab stays unlocked only across a real reload; a reopened tab, a restored browser session, the address typed
  again or a phone browser reloading a tab it had dropped ask for the password (docs/CRYPTO.md). A page brought back from the browser's back/forward cache starts again and checks the session.
- Android: the map doesn't stay on screen when the app locks, and the map's cache of loaded map images is cleared at
  lock, sign-out and when the map is turned off.
- Mac: Share and Save stop at lock and sign-out; copies of files dropped from other apps are deleted when their upload
  is cancelled or removed and at sign-out; thumbnails and search entries still being opened at lock don't stay in
  memory.
- Mac: the Touch ID key's handle is in the login keychain, readable only by the app (it was a file other programs of
  the same user could read). macOS asks once for the Mac's password after an update until the app is signed by Apple.
- Updates of crypto and storage libraries (libsodium, x/crypto, JNA, SQLite) are never merged automatically.
- The web app's crypto is tested against the same committed vectors as the decrypt tool and the Mac app.
- Server image: the package manager, zlib and OpenSSL are no longer in it (only the package manager and busybox's
  https client used them); this clears zlib's CVE-2026-4738 and keeps such alerts out. The shell for the `cipherfilm`
  console command stays.

## [2.5.1] - 2026-11-09

The server commands work in any container console, such as Portainer's: `cipherfilm status`.

### Changed
- Server image: Alpine instead of distroless, so the container has a shell. The server commands now work in
  Portainer's (or any) container console: open it with `/bin/sh` and type `cipherfilm status` (docs/SERVER-COMMANDS.md).
  `cipherfilm` on its own lists the commands. The app still runs as the same unprivileged user (compose.yaml keeps it
  read-only, without capabilities); nothing is added from the package index, so the image is the pinned base plus the app.
- Server commands refuse to run as root on data the server owns as its own user (a console opened as root): the files
  they create would lock the server out. Typing `/app` in the console no longer gets as far as touching the data: a
  second server stops at the busy port first.

### Security
- E-mail addresses with control characters are refused (invites, sign-up, sign-in), so none can rewrite what the
  server commands print in an operator's terminal.

## [2.5.0] - 2026-11-09

Security fixes from an audit of the whole product, limits for the public demo, and the Android build is signed apart
from where it is built.

### Security
- Android: libraries other modules bring along are raised past known security fixes: Gson 2.11.0 (from 2.8.6, in
  Expo's core), commons-io 2.18.0 (from 1.4, in Expo's file system) and Guava 33.7.2 (from 33.3.1, in Media3 and
  Glide). The app's Gradle libraries are now reported to GitHub's dependency graph, so Dependabot raises alerts for
  them too (only what goes into the app, not the build tools).
- The published server image is scanned with Trivy weekly and after each release; findings appear under the
  repository's Security › Code scanning.
- Server: a list page gives its database connection back before it is sent, so slow or many large lists of one
  account can't hold up everyone else; incremental lists (`?since`) read only as many rows as one page carries.
- Server: a part sent again while it is already stored needs room in the storage limit while it is received.
- Server: the public demo login gets no device cookie, so one visitor's wrong passwords can't block the others.
- Server: the public demo login is limited per visitor (address): requests (10 a second on average, 300 at once),
  sign-ins (30 an hour, counted even when they succeed) and list requests (one visitor can't hold the account's
  turns). It gets no search models through the server, and the server passes models through to older apps only two
  at a time. Other accounts on the same server, an app-store reviewer's included, are not limited this way.
- Server: request headers are capped at 64 KB.
- Server: deleting an account also removes its invite and its mentions in the activity log; only the entry of the
  deletion itself keeps the e-mail address, as the delete-account page says.
- Restore: what happened to the accounts after the backup stays as it is: changed passwords and recovery keys,
  roles, disabled and deleted accounts (they stay disabled), withdrawn invites and the activity log. This also holds
  for the demo server's daily reset. `restore.sh` and `fotocrypt.sh restore` refuse archives with hard links.
- Web: signing out (or in) in one tab ends the session in the browser's other tabs too; they forget their keys and
  the decrypted library at once.
- Mac: an item id from the server becomes a folder name only after it passed the id check, and items that can't be
  read aren't shared or dragged out; a watched-folder pass stopped by signing out writes nothing more for that account.
  The live-update stream, dates and duplicate list entries from the server are handled without crashing.
- Android: a file that makes the phone's decoder hang no longer holds up the backup for good: after a while it
  counts as failed and the backup goes on.
- Releases publish only the exact files their build jobs made (checked by checksum), the Android build runs no npm
  install scripts, and it is built without the signing keys: a separate job signs it, runs none of the build's code
  and does so only for commits on master.

### Fixed
- Android: saving a video says it went to Movies › Cipherfilm (it said Pictures).
- Web and Android: the library appears once the first screen's photos are decoded, never as empty tiles.
- Android: Report a problem opens in the browser (the GitHub app dropped the prefilled form).
- Android: a video whose file says "no date" (MP4 date 0, written by some apps and tools) is no longer filed under
  January 1, 1904; it gets the upload time, like a photo without a date.
- Docs: the threat model says the search models come from Hugging Face.
- Apps, README and store texts: Hugging Face is named as the trademark of Hugging Face, Inc., with whom Cipherfilm
  is not affiliated.

## [2.4.1] - 2026-11-08

The Android app turns with the phone and fills tablets.

### Changed
- Android: the app turns with the phone and fills tablets and foldables (it was locked to portrait; from Android 16
  large screens ignore that lock). The photo viewer stays on the same photo when the phone turns and measures the
  system bars again.

## [2.4.0] - 2026-11-08

"Report a problem" in every app, and fixes for naming people, the German privacy policy and reloads on the web.

### Added
- "Report a problem" in every app (Android: Account, under About; web: the account menu; Mac: the Help menu and
  Settings). It opens GitHub's issue form in the browser and, if you agree, fills in this device's details: the app
  version, the system and model (or browser and system), and the server's version. The dialog shows exactly that line
  first; "Without details" opens the empty form. The app sends nothing itself, and never the server address, e-mail,
  photos or names. Android has the dialog in German too.
- Issue forms on GitHub for problems, ideas and questions; security reports go to private vulnerability reporting.

### Fixed
- Android: naming a person said "No photos of this person" until the People list was opened again (with a big
  library the faces are grouped again for a while after naming); the photos now stay, with the new name.
- Android: the privacy policy opens in German (cipherfilm.app/de/datenschutz) when the app speaks German.
- Android: the server's notice for the public demo ("changes are turned off") is in the app's language.
- Web: a reload right after signing in or unlocking could ask for the password again; the tab now finishes
  keeping the key for reloads before it shows the library.

## [2.3.0] - 2026-11-08

The Android app in German, a full-screen photo view, and fixes for backup and search found on a real phone.

### Added
- Android: the app in German when the phone (or Android's per-app language) is set to German; everything else stays
  English. Dates and numbers follow the language. Search words for what is in a photo stay English (the on-device
  models understand English); names, dates and file names work in German too.
- Android: a tap on a photo or video hides the app's bars and Android's status and navigation bars, as in other
  gallery apps; another tap brings them back. Swiping keeps the state; leaving the viewer always restores the bars.
- Android: the Backup screen shows the upload speed (over the last few seconds, across the files under way), how many
  are left and a progress bar while a backup runs.

### Changed
- Android: clearer wording when setting up backup on a phone that never backed up: "Only new photos and videos from
  now on" or "Also the N photos and videos already in these folders" (ones already in the library are skipped). No
  more "N aren't in Cipherfilm" and "Back up these too" right after setup.
- Android: the backup is faster on real phones. Reading photos, thumbnails and EXIF ran on the one thread that also
  starts every request and reads every response, so the three files under way waited on each other's thumbnails; it
  has threads of its own now. A backup without the upload service (Google Play's automatic runs) indexes the new files
  for search after the uploads instead of between them, and the open Backup screen no longer reloads the whole photo
  library at every step of a run.

- Android: the loading badge in the photo viewer sits small in the bottom-left corner instead of large over the photo,
  and shows while a video buffers.
- Android: search jobs (model downloads, checking them, opening the models, looking at photos, the index) run on
  threads of their own. They held the one thread every request goes through, so the app stalled while the phone
  indexed. Indexing starts right after the models are downloaded, new photos join a running index instead of
  restarting it, and the search settings open at once while indexing runs.

### Fixed
- Android: the Albums tab showed an empty page while albums loaded; it shows the loading badge now, and so do an album,
  a person and search results while they load (an album or person that no longer exists says so instead of loading
  forever).
- Android: decrypted copies made for sharing are deleted 15 minutes later even when Android ended the app meanwhile,
  and decoded pictures leave the image memory cache when the app locks.
- Android: the backup notification's "Backing up n of m" no longer jumps back (23, 20, 23, ...) while several files
  upload at once; it counts what the run is done with and shows the speed.
- Android: "Run in the background" shows "Allowed" when Android's battery setting for Cipherfilm is "Optimized" (on
  Android 14 and later: "Allow background usage" on), and offers to open the settings only when it is "Restricted".
  Search settings use the same check. Notifications show as off when the backup's own notification channel is off.

## [2.2.0] - 2026-11-07

Live updates across devices, faster Android backups, a loading badge everywhere, and search that stays complete with
explicit search on. The database gets a change counter per account at the first start (automatic, nothing to do).

### Added
- Live updates: a photo uploaded on the phone shows in the web app and the Mac app within a second or two, without a
  reload, and so do deletes, the trash, restores, favorites, albums and names of people. The server keeps a change
  counter per account and pings that account's other devices over `GET /api/events` (Server-Sent Events) with only
  the counter and which lists changed; they load those lists through the usual API. The Android app listens while it
  is on screen and unlocked, never in the background. Streams end with their session (sign-out, signed out from
  another device, password change, disabled or deleted account) and are limited per session, account and server.
  Behind nginx, turn off buffering for `/api/events` (docs/SELF-HOSTING.md); a proxy that buffers it anyway makes the
  apps load the lists every 15 seconds instead.
- Live updates load only what changed. Before, every ping made each device fetch the whole library again (and the
  Mac decrypt all of it); during a 200-photo backup from the phone that was the whole list every second or two. Now
  `GET /api/items?since=<cursor>` (and `/api/trash?since=`) answers with the records created or changed after the
  cursor, the ids of those that left the list, and the next cursor, page by page; the apps fetch and decrypt only
  those and merge them by id. The whole lists hand out the cursor with their first page; `?after` paging and the whole
  list work as before for older apps, and newer apps fall back to them against an older server. Measured with 3,000
  synthetic items: the whole list is about 2.1 MB in two requests; one favorite on another device is 0.8 kB with one
  record; 200 new photos are 81 kB with 200 records. Android also keeps the cursor with its cached list, so the next
  start asks only for what changed; the Mac does the same after unlocking.
  The server numbers every change per account (`items.rev`, `users.items_rev`, set by database triggers in the
  change's own transaction) and keeps a tombstone for each deleted item for 30 days. A cursor older than the kept
  tombstones, from before a restore (`restore.sh` starts a new epoch), or otherwise unknown, gets `"reset": true` and
  the app loads the whole list once. The migration runs at the first start; nothing to do.
  Even with a cursor, each app loads the whole list at least once a day.
- A loading badge on the web, Android and the Mac, so a wait is always visible: the Cipherfilm mark on a round seal
  whose edge is a turning teal ring; while it waits, tiles pass over the photo in the mark and the padlock closes, as in
  the website's picture. It shows large with what is happening while the app starts, the library, albums, favorites,
  trash, people and search load, and while a photo decrypts or a video is prepared; small in busy buttons ("Signing
  in…", "Saving…") and status lines. It follows light and dark mode, appears only when a wait is noticeable and, with
  reduced motion, only fades. Upload and download progress bars are unchanged.
- `APP_BIND`: the address the app listens on (default `127.0.0.1`), so a reverse proxy that runs in a Docker container
  can reach it (the Docker bridge's address).

### Changed
- Android: automatic backup uploads three files at once, and checks which account the session belongs to every few
  files instead of before and after each one, so many small photos wait far less on a slow link. A folder's place
  still moves only past files that are done, and nothing counts as backed up before a check confirms it went to the
  right account.
- Web: lock and sign-out overwrite the master key's bytes, not only drop the reference.
- CI runs on branches only; a release tag is checked (identity included) and built by the release workflow alone.
- Dependabot works again: GitHub had rejected the whole `.github/dependabot.yml` (per-semver cooldowns aren't supported
  for docker, docker-compose and GitHub Actions), so no version update ran since the repository was created. The
  identity check accepts GitHub's bot noreply addresses (`…+dependabot[bot]@users.noreply.github.com`) and
  Dependabot's sign-off. Playwright's browser image for the e2e suite follows its npm package (one version to bump); the Mac app's
  Swift package is checked by hand (Dependabot can't resolve it without the downloaded ONNX Runtime).

### Fixed
- Search and people were empty on devices without explicit search (the Android app from Google Play, older apps,
  devices of people not allowed it) once an account turned explicit search on: switching deleted the standard
  (MobileCLIP) index and only the explicit one was built. Now the indexing device (Android, Mac) keeps both current
  while explicit search is on: each photo is looked at once with both image models, faces are found once, and two
  entries are stored. Turning explicit search on deletes nothing; turning it off still deletes the explicit index.
  Accounts that lost the standard index get it back: the indexing device notices the missing entries (the index
  list now counts them on its first page) and makes only those, with the faces it already found. Costs one more image
  model pass per photo, and MobileCLIP's image model (143 MB) on the indexing device, while explicit search is on.
- Android: a backup run that dies between finishing uploads and their account check (they are checked in batches)
  no longer uploads those files again: they are noted on the phone and confirmed by the next run.
- Web: albums no longer say "No albums yet" (and an album "no longer exists") while they are still loading, and
  favorites no longer say "No favorites yet" while the library loads.

## [2.1.8] - 2026-11-07

Simpler self-hosting, and the privacy policy inside the Android app.

### Added
- Android: a "Privacy policy" link on the connect screen and under Account (Google Play asks for it inside the app).

### Changed
- Android, Google Play build: automatic backups no longer run in the foreground service; only "Back up now" and shares
  do (Google Play's rules for data transfers). Automatic runs work in WorkManager's time and continue in the next run;
  a video too large to finish in one waits for "Back up now" (a notification and the Backup screen say so) instead of
  starting over every run, and the photos after it go on. The GitHub build is unchanged.
- `compose.yaml` uses the released image (`ghcr.io/basmatiactivist/cipherfilm:2`) instead of building from source, and
  replaces `deploy/quickstart/compose.yaml`: download it with `curl` and start it. Building from source:
  docs/SELF-HOSTING.md.
- Deployment simplified: Cipherfilm only needs HTTPS in front. `compose.yaml` is the one production file; the app
  listens on `127.0.0.1:8080` for any reverse proxy (Caddy, nginx, Traefik, a Cloudflare Tunnel, Tailscale Serve, …),
  and `PUBLIC_HOSTS` is required (it replaces the quickstart's `DOMAIN`).
- Backups: back up the data folder with your own tool after `/app backup`; `scripts/backup.sh` and
  `scripts/restore.sh` stay. Any tool can report its result to Admin › Server with `/app backup-report`.

### Removed
- The bundled overlays `compose.tailscale.yaml`, `compose.proxy.yaml`, `compose.caddy.yaml`, `compose.domain.yaml` and
  `compose.kopia.yaml`, their `deploy/` folders, `scripts/kopia-snapshot.sh`, `docs/BACKUP-KOPIA.md` and
  `docs/OWN-DOMAIN.md`.

**Existing installs:** the server works as before and your compose files keep working, but `git pull` deletes the
removed ones, and the new `compose.yaml` doesn't combine with them. Either put your own proxy in front of
`127.0.0.1:8080`, or keep running from a copy of the 2.1.7 files (`mkdir ../cf-2.1.7 && git archive v2.1.7 | tar -x -C ../cf-2.1.7`,
with your `.env`; the volumes keep their names) and set `CIPHERFILM_IMAGE` to the new release. Quickstart installs:
keep your file (it has Caddy), or switch to the new `compose.yaml` behind your own proxy.

## [2.1.7] - 2026-11-07

### Fixed
- Search on apps up to 2.1.3 (still in Google Play's closed test): they stopped with "the server answered 302",
  because the server sent them on to Hugging Face and they follow no redirect. The server now passes the pinned files
  through to them, resumable; newer apps keep downloading from Hugging Face directly.
- Mac: "Indexing 43 of 29". A library refresh while photos were being indexed queued them again, so they were indexed
  and counted twice.
- Public demo: an app that tries to index gets the answer it gets when another device indexes, so every version only
  reads the prebuilt index instead of failing or retrying.

## [2.1.6] - 2026-11-06

### Added
- `DEMO_LOGIN`: a demo server's sign-in page shows the public demo login, with an "Open the demo" button that signs
  in. Only for an account in `DEMO_ACCOUNTS`; the server refuses to start otherwise.

## [2.1.5] - 2026-11-06

A public demo login, and releases that survive a missing Mac runner.

### Added
- `DEMO_ACCOUNTS`: read-only public demo logins. Such an account can sign in, look, download and search. It stores
  nothing at all (visitors share it, so one would read what another stored): the search index is built before the
  account is listed, and the apps only read it. Each visitor sees only its own device; uploads, edits, albums, account changes, recovery and admin actions get a
  403 ("This is the public demo: changes are turned off."). Every write route is closed to it unless listed, and a
  test walks every route. Web, Android and Mac say "Public demo · read-only · resets every hour" and hide upload and
  account deletion; Android doesn't turn backup on for it and says why.
- `deploy/demo`: how to run a demo server (visitors signed out every hour, the whole server reset daily from a seed), and a script that makes the demo account from an
  invite link.

### Changed
- Search engines don't list a Cipherfilm server: every answer carries `X-Robots-Tag: noindex, nofollow, noarchive`,
  the web app has a robots meta tag, and `/robots.txt` keeps crawlers out of the API.
- Releases: "Re-run failed jobs" on a release run attaches what came later (the Mac app, when GitHub had no macOS
  runner) to the existing release instead of failing; Google Play isn't uploaded twice.

## [2.1.4] - 2026-11-06

Search models now come straight from Hugging Face, so the server image drops about 850 MB of models (compressed:
about 784 MB down to 11 MB).

### Changed
- Android, Mac and web download the search models from Hugging Face at URLs pinned to a commit, not through your
  server (slow and often stuck over a tailnet). Every file is still checked against its size and SHA-256. Hugging
  Face sees the device's IP address, nothing of your photos; the apps say so before the download.
- Android: the model download resumes after drops, retries with backoff and drops a stalled connection.
- One model list (`server/models.json`) for the server and every app.
- The server image no longer contains the models (no `MODELS_DIR`). Apps that still ask the server (2.1.x) are
  redirected to the same pinned Hugging Face URL, with the same sign-in and explicit-search checks.
- Web: the Content-Security-Policy allows `huggingface.co` and its CDN (`*.hf.co`) for the model.
- Android: "Immediately" locks every time you leave the app; Android screens the app opens itself (photo picker,
  permission prompts, share sheet) lock only after 10 minutes. After an automatic lock the fingerprint prompt shows
  at once. Account › Lock automatically is now "Lock when you leave the app".
- Android: "Run in the background" updates when you return to the app; on Xiaomi phones it says where to set the
  battery saver to "No restrictions".
- Web: sign-out is instant; the server is told in the background.
- Shorter, plainer texts on Android, Mac and web, in server error messages and command help, and in the docs.
  Deleting no longer says "for good".
- Google Play: the German listing uses the English name, "Cipherfilm: Encrypted Photos".
- README shortened; deployment moved to docs/SELF-HOSTING.md, tools to docs/TOOLS.md. SECURITY.md links to private
  vulnerability reporting.

### Fixed
- Android: locking no longer lets Android stop a running search model download.
- Android: "Search your photos?" is asked once, and only on the library screen.
- Android: no more "Cannot read property … of null" banners when an answer is cut off or the connection drops.
- Web: lock and sign-out cancel requests still in flight, so no late answer is used after the keys are gone, and a
  late 401 no longer shows "Your session has ended".

## [2.1.3] - 2026-11-06

Automatic lock on Android, and the Google Play build is the Play build again.

### Added
- Android: Account › Lock automatically: immediately, after 1, 5 (default) or 15 minutes in the background. The key
  now leaves memory when the time is up, not only when the app is opened again; the lock screen then waits for a tap
  before asking for the fingerprint.
- Android: Account › Lock when the screen turns off.

### Fixed
- Google Play: the bundles of 2.1.1 and 2.1.2 were built as the GitHub app and offered the explicit search model.
  The release now builds the Play bundle as the Play build and checks it.
- The test-account script for the local test server (mobile/dev) runs again.

## [2.1.2] - 2026-11-06

The same app as 2.1.1, now uploaded to Google Play's internal testing track by the release itself.

### Fixed
- Releases: the Play bundle is signed with the key Google Play takes for uploads (the app signing key until the
  separate upload key is registered), so the automatic upload is accepted.

## [2.1.1] - 2026-11-06

Android fixes, and releases go to Google Play's internal testing track by themselves.

### Fixed
- Android: a video fills the viewer like the photo under it, instead of looking cut off and small.
- Android: an empty file (0 bytes) is skipped by the backup and named under Backup ("The file is empty") instead of
  being uploaded as an empty photo; sharing an empty file is refused with the same words.
- Android: a backup with nothing new no longer asks the server (every 15 minutes), and the Backup screen no longer
  says "Everything is backed up" and "Can't connect" at once while the server is down.
- Android: the switch rows under Account line up with the rows around them; the battery hint names OPPO and OnePlus.

### Changed
- Releases upload the Play bundle to Google Play's internal testing track; production is a hand-started workflow
  (Google Play promote). Setup in docs/RELEASING.md, "Google Play from CI".

## [2.1.0] - 2026-11-06

A security release: a fourth full source audit (whole repository, with servers exposed to the public internet as the
threat model) and every finding fixed, plus what Google Play needs. **Operators:** behind your own reverse proxy
(`compose.proxy.yaml`, `compose.caddy.yaml`) `PUBLIC_HOSTS` is now required, and `X-Forwarded-For` is only trusted
from `TRUSTED_PROXIES` (default: loopback and private addresses). The Caddy of the own-domain setup runs as a normal
user now; it fixes its volume's owner on start.

### Security
- Search models are only downloaded by signed-in people.
- Storage limits also count the search index and the people list; tiny files are charged the disk blocks they take;
  list pages are capped in size and per account.
- Sign-in: a bounded queue for password checks, recovery limited per account for known browsers, `X-Forwarded-For`
  only from a trusted proxy, setup closed once an account exists, signing in again ends the previous session.
- The admin activity log can no longer be flushed by users' own sign-outs; a restore keeps device sign-outs made after
  the snapshot.
- Android: a running backup stops when the account or server changes, background jobs never move the app's server,
  shared files are confirmed before upload, deletion only for the phone's own photos, size checks in native code.
- Mac: hardened runtime, upload queue bound to its account, validated ids, names, sizes and segment counts, bounded
  downloads and image decoding, locks when the Mac sleeps or the screen locks.
- Web: upload queue bound to its account, origin checks for workers and the service worker, stricter metadata checks.
- Tools: the decrypt tool keeps every file inside `--out` and checks ids; the uploader refuses odd server answers.
- Releases: no build caches, only tags on `master`, signing keys in a protected environment, provenance attestations
  for every file, Caddy and base images pinned.

### Added
- The installed version of the app and of the server is shown (Account in the web app and on Android, Settings on the
  Mac).
- Android: search is ready seconds after unlocking, from an encrypted copy of the index on the phone (bound to the
  account, deleted at sign-out).
- Install and update the Android app with [Obtainium](https://obtainium.imranr.dev/) (docs/INSTALL.md).
- **Delete your own account:** Account › Delete account in the web app, the Android app and the Mac app (Settings ›
  General). After the password it deletes the account with all its photos, videos, albums, people and search data
  from the server, signs out every device, and each device deletes what it keeps. The only active administrator
  must make someone else an administrator first. Server: `DELETE /api/me` with the current sign-in proof and the
  CSRF token, recorded in the admin log.
- Android: before Android asks for access to photos (Backup, Free up space), the app says what it reads and where it
  goes (only to your own server, encrypted), with Continue / Not now.
- Releases also attach `cipherfilm-play-X.Y.Z.aab`, the bundle for Google Play (signed with the upload key; the app
  is signed by the same key as the APK), and every Android build is checked for 16 KB memory pages.
  `make play-aab VERSION=X.Y.Z` builds the bundle locally.

### Fixed
- Android: "Also the ones already on the phone" applies to every chosen folder, so older photos are backed up; the
  Backup screen counts older photos that aren't in Cipherfilm instead of saying everything is backed up. A file the
  backup keeps failing on no longer blocks the ones after it.
- Android: one upload notification that updates (file, n of m, progress) and one summary at the end.
- Android: sign-in works again with the app built since 2.0.1.

### Changed
- Android 7 to 12: the app can read the photo library again (`READ_EXTERNAL_STORAGE`, only up to Android 12), so
  automatic backup works there too; before, it needed Android 13. Free up space still needs Android 11.
- Android 14 and later: "Allow limited access" works throughout; Backup backs up the photos you chose and offers to
  change the choice, Free up space finds the chosen ones.
- Android: search indexing no longer runs in the upload service (a foreground service for transfers only). Photos
  the backup uploads with the service running are indexed by the next background run instead.
- The Android app from Google Play doesn't ask Android directly to ignore battery optimisation (it opens the list in
  Android's settings) and doesn't offer explicit search. The APK from GitHub keeps both.

## [2.0.1] - 2026-11-05

### Changed
- New logo and app icon, "Photo lock": one teal padlock whose body is the photo. It replaces the photo-plus-padlock
  mark in the web app (logo, favicon, home-screen icon), the Android app icon (including the themed icon) and the Mac
  app, Dock and menu-bar icons.

### Added
- `docs/INSTALL.md`: where to download each part and how to install it, independent of the version.
- `deploy/quickstart/compose.yaml`: the released image behind Caddy with automatic HTTPS, from one file.

## [2.0.0] - 2026-11-05

The project is now called **Cipherfilm**. The encryption format is unchanged: every photo, album, search index and
backup made before stays readable, and `cipherfilm-decrypt` opens old backups. Because the app ids, the image and the
setting names changed with the name, every device signs in once more.

### What you have to do
- **Android:** the app has a new id (`app.cipherfilm`), so it installs as a new app next to the old one. Install
  `cipherfilm-android-2.0.0.apk`, sign in, turn backup and fingerprint unlock on again, then uninstall the old app.
  Backup matches files by name and size, so nothing is uploaded twice. Photos you save from the app now go to
  `Pictures/Cipherfilm`.
- **Mac:** Cipherfilm is a new app (`app.cipherfilm.mac`) with its own settings. Install `cipherfilm-mac-2.0.0.zip`,
  sign in, choose the export folder and the watched folders again and re-enable Touch ID; then delete the old app.
  Export folders now carry a `.cipherfilm-export` marker, so point the export at a new empty folder (or delete the old
  marker file first).
- **Server:** the image moved to `ghcr.io/basmatiactivist/cipherfilm`. The compose project and volume names changed
  (`cipherfilm-prod`, `cipherfilm_data`, `cipherfilm_caddy_data`, …): set the `*_VOLUME` variables in `.env` to your
  old volume names, or copy the data into the new volumes, before you start the new stack.
- **Environment variables:** they now start with `CIPHERFILM_` (`CIPHERFILM_IMAGE`, `CIPHERFILM_PASSWORD`,
  `CIPHERFILM_RECOVERY`, `CIPHERFILM_UPLOAD_STATE`). The old names are no longer read; rename them in `.env` and scripts.
- **Web:** sign in once more; the browser's old caches are not used any more.

### Security
- GitHub Actions hardened: every action pinned to a commit hash, no token left in checkouts, releases built without
  caches and handed only the signing secrets, Dependabot updates only after a cooldown and merged through GitHub's
  own auto-merge once the required checks pass, release files checked for build paths, CodeQL and OpenSSF Scorecard
  for the public repository. Checked with actionlint and zizmor (no medium or high findings).
- The Mac apps of 1.8.0 to 1.11.1 and the Android apps of 1.9.0 to 1.11.1 were built on a personal machine and
  contained its file paths; they were removed from those releases. `scripts/check-artifacts.sh` now checks every
  release file for such paths before upload, and the Mac build maps them away (docs/RELEASING.md).

### Changed
- Renamed to Cipherfilm everywhere: apps, server, image, tools (`cipherfilm-decrypt`, `cipherfilm-upload`), release
  files and documentation. Request headers are now `X-CF-Device` and `X-CF-Session`; all clients and the server ship
  together.
- Web: the first load fetches about 30 % less code (189 instead of 268 KB compressed). The main thread uses libsodium's
  standard build; the sumo build with Argon2 is only in the sign-in worker. The lightbox, people, account, admin and
  recovery screens, the EXIF reader, the ZIP writer and the recovery word list load when first needed.
- Web: previews are kept encrypted in the browser like thumbnails (up to 300 MB, least recently used go first; lock and
  sign-out delete them), so paging back in the viewer downloads nothing again. Search waits 150 ms after typing stops.

## [1.11.1] - 2026-11-05

### Changed
- Admin › Users: explicit search is a button like the other actions ("Allow explicit search" / "Turn off explicit
  search") instead of a checkbox, with an "explicit search" badge on the account; the actions sit in one row under
  the account's details.
- Admin › Activity reads as sentences, grouped by day ("Today", "Yesterday", the date), with the time and an icon:
  "You made anna@… an administrator", "The server console signed out every device of …".

## [1.11.0] - 2026-11-05

### Added
- Server commands, like Immich's: `docker compose exec app /app help` lists them. `status`, `list-users`,
  `make-admin`, `revoke-admin`, `disable-user`, `enable-user`, `delete-user --yes`, `set-quota`, `allow-explicit`,
  `deny-explicit`, `list-sessions`, `sign-out [--wipe]`, `invite` and `reset-password` (which explains why a password
  can't be reset on the server, and what works instead). Changes go to the audit log as "server console";
  docs/SERVER-COMMANDS.md.

## [1.10.0] - 2026-11-05

### Changed
- One design system for all three apps: colors (light and dark), type roles, spacing, radii, shadows and motion live in
  `design/tokens/tokens.json` and are generated into the web, Android and Mac apps (`make tokens`; DESIGN.md, "Tokens").
  The web looks exactly as before. Android and the Mac now use the web's dark palette, the same corner radii and one
  type scale; the Mac's tiles show the favorite heart in the same dark disc as the other apps.

### Fixed
- Mac: the primary button in dark mode had white text on light teal (2.5:1); it is dark ink now (7.8:1).
- Mac: text fields show a teal border while they have the keyboard focus.
- Android: the tick in a checked box was white on light teal in dark mode; it now takes the readable color.
- Android: the "waiting" dot in Backup was Material's stock pink; it is a neutral now.
- Web: the dismiss button of a message and an upload's cancel button are 44 px on touch screens.

## [1.9.1] - 2026-11-05

### Fixed
- Mac: Search & People showed "Can't connect to the server" while the server was fine. Small requests (index pages,
  the people document) allowed only a 20-second pause, which a model download over a relayed tailnet could exceed,
  and the model download gave up after eight tries without data. Requests now allow a one-minute pause, the download
  retries with backoff until it is done and says why it waits, and each failure says what happened (timed out,
  dropped, offline, refused, or the server's answer, such as 404 or 502) and which step of search it stopped.

## [1.9.0] - 2026-11-05

### Added
- **Devices** (web, Account › Devices): every device signed in to the account, with its name, when it was last
  active and which one indexes for search. "Sign out…" ends one device's session, "Sign out all other devices" all
  others. A device signed out this way is told so at its next request (`X-CF-Session: revoked`) and deletes what it
  keeps of the library (web: keys, caches, the kept key; Android: as at sign-out). The apps send a device name
  (`X-CF-Device`, e.g. "Pixel 8 (Android app)"); browsers are named from their User-Agent ("Firefox on macOS").
- **One device indexes.** Per account one device computes the search index; the others only read it and download
  only the small text model (about 66 MB, or 256 MB for explicit search, instead of 250 or 650 MB). The first device
  that indexes becomes that device; "Index here" in the app's search settings moves it. The settings say which device
  it is. Two devices indexing at once did the work twice and, with two models, overwrote each other's entries.
- Android: downloading the search model and indexing go on when the app leaves the screen, in the foreground service
  with a notification ("Downloading the search model · 300 MB of 647 MB", "Indexing for search · 140 of 210").
  Before, both stopped until the app was opened again.
- Web: a reload no longer asks for the password. The tab keeps the key, encrypted with a non-extractable browser key,
  in its sessionStorage; closing the tab, Lock, sign-out or being signed out from another device forgets it.

### Changed
- Sessions last while they are used: 30 days after the last request, at most a year after signing in (before: 14
  days after signing in, and one day without use). Every device had to sign in again every two weeks.
- The server keeps search index entries per model (standard and explicit), so one model's entries never overwrite the
  other's; switching deletes the other model's entries on the server. Entries from before stay readable.
- Faster: the server writes a session's "last seen" at most once a minute (before: with every request, every
  thumbnail included), sorts the library list from an index and sends 2000 items per page instead of 500. The web
  decrypts only new or changed items when the list reloads during an upload (before: all of them every five seconds),
  and the grid's tiles render again only when they change. Android decrypts the library once at start (before: twice),
  renders grid rows only when they change, and starts backup bookkeeping and search after the grid is shown.
- Android and web: switching between standard and explicit search deletes the other model at once (Android: its
  two files, a half download included; web: its text model in the browser's cache); turning search off (Android) or
  signing out (web) deletes all of them. The tokenizer and the face models are shared and stay while search is on.
- Android: where an admin allows explicit search, turning on search always asks "Standard" or "Explicit" first, with
  the real download size for this phone, and only then downloads the chosen model. Before, it downloaded MobileCLIP and
  offered the choice only afterwards.

### Added
- Mac: for people an admin allowed explicit search, turning on search asks which model first, "Standard search
  (MobileCLIP, 250 MB)" or "Explicit search (LAION, 600 MB)", in Settings and in the question after the first unlock,
  and downloads only that one. The switch in Settings › Search & People still changes it later.

### Fixed
- The explicit model (600 MB) never finished downloading over a slow connection: the server cut every model download
  off after 30 minutes, and the apps started again ("server not reachable"). Now a download is cut off only when it
  stalls for two minutes. Android also resumes as long as bytes keep coming and waits out a restarting server.
- Android: choosing "Standard" in the model question kept explicit search if it had been chosen before, and the
  question didn't come up when the admin had allowed explicit search after the app signed in.
- Android: the index vanished and was rebuilt after switching between standard and explicit search, or when another
  device used the other model (see "One device indexes" and entries per model above).
- Mac: the search models never finished downloading from a slow server (a tailnet relayed through DERP brings about
  280 KB/s, so 250 MB take 15 minutes): the download had a 10-minute limit and then showed "Can't connect to the
  server". It now has no overall limit (two minutes without a byte count as a drop), resumes a dropped download where
  it stopped (HTTP Range, also after quitting), tries again with backoff as long as bytes keep coming, and shows the
  progress, speed and time left ("40 MB of 250 MB · 280 KB/s, about 13 min left") or why it is waiting.
- Mac: switching between standard and explicit search deletes the other model's files in both directions (switching
  to explicit search kept MobileCLIP's 210 MB); the tokenizer and the face models are shared and stay.
- Mac: a second copy of the app (one started from Downloads while another runs from Applications) now shows the
  running one's window and quits, instead of both uploading, exporting and indexing.
- Mac: the app built by GitHub Actions (1.7.2, 1.7.3) quit at launch: it was signed ad hoc with the hardened runtime,
  and macOS then refuses the embedded ONNX Runtime ("different Team IDs"). Ad-hoc builds no longer use the hardened
  runtime, and CI now starts the app once to check. The 1.8.0 Mac app (built locally) was not affected.

## [1.8.0] - 2026-11-04

### Added
- Explicit search, off for everyone until an admin allows it per person (Admin › Users, "Explicit search allowed";
  admins included). The person then turns it on in Search settings on any device; it applies to the whole account.
  Search then uses LAION's uncensored OpenCLIP ViT-B/32 (`laion2b_s34b_b79k`, the model Immich ships, MIT, about
  600 MB) instead of MobileCLIP S2, and every device indexes the library again; turning it off goes back. The
  server serves its files only to people allowed it. Immich's ONNX export was checked against LAION's original
  weights (identical vectors). Where the models come from and what was checked: docs/MODELS.md.
- Android: explicit search as above, and search ranked like Immich's: every indexed photo, best match first, no
  cut-off; people, dates, videos and favorites in the query narrow the ranking.
- Server: index writes carry the entry's model tag; where explicit search is allowed, writes without it (from apps
  before this version) are refused with "update the app", so two app versions can't overwrite each other's entries.
- Release: goes out without the Mac app when GitHub has no macOS runner; it is then built locally and attached.
- Mac: explicit search for people an admin allows it: a switch in Settings › Search & People (shown only to them)
  turns it on for the whole account, saved in the encrypted people document. The Mac then downloads LAION's
  ViT-B/32 (about 600 MB, with the session) and looks at every photo again; turning it off goes back to MobileCLIP,
  looks again and deletes the 600 MB. A change made on another device or by an admin is picked up within about a
  minute. Its vectors match the Python reference (ONNX Runtime 1.31.1, Pillow's bicubic resize): text cosine 1.0,
  images 0.990 to 0.9999.
- Mac: search by what is in a photo ranked like Immich, for both models: every indexed photo best match first, no
  cut-off, 200 at a time as you scroll; people, dates, videos and favorites in the query narrow the ranking.
- Web: search by what is in a photo ("dog", "beach", "birthday cake"), as in the Android and Mac apps. The browser
  never looks at photos: it uses the image vectors the apps stored in the encrypted index, opened with the account's
  key, and turns the words into a vector with the same text model (ONNX Runtime Web 1.31.1 in a worker, downloaded
  once from your own server, checked against its SHA-256 and kept in the browser's cache). Ranked like Immich:
  matches by name first, then every indexed photo best match first, 200 at a time as you scroll. Dates, videos,
  favorites and people's names narrow the list: "Anna beach 2023" is Anna's photos from 2023, beach first. Search by
  name now also finds people. Without an index the empty result and Account › Search say to turn on search in the
  Android or Mac app.
- Web: Account › Search, with an "Explicit search" switch for people an admin allows it. It applies to the whole
  account: the Android and Mac apps index the library again with LAION's ViT-B/32, and the browser searches with its
  text model (254 MB, fp32; removed from the browser at sign-out). An int8 copy was tested and rejected: its vectors
  differ too much from the full model's (cosine 0.89 on average, 0.55 at worst).

## [1.7.4] - 2026-11-04

### Added
- Mac: the arrow keys move through the photo grid (⇧ adds to the selection), Space or Return opens the photo.
  VoiceOver reads every tile as a photo or video with its date, and the viewer's icon buttons, arrows and filmstrip by
  name.
- Web: Favorites. A heart in the viewer (key F), in the right-click menu and in the selection bar marks photos; the
  new Favorites page (G then F) lists them, a small heart marks them in the grid, and search finds "favorites".
  Favorites set on the phone or Mac show up in the browser too, and the other way round.
- Web: dark mode that follows the system: the same ink and paper with the light off, every text at WCAG AA contrast
  or better.
- Web: Lock in the account menu drops the keys from memory and asks for the password again, without signing out.
- Web: Select all and Select none in the selection bar on every page with photos, the timeline and the trash
  included (on phones Select all stays in the head of albums, people and favorites, so the bar keeps one row).
- Android: zoom in the viewer: double-tap a photo for a closer look (again for all of it), pinch up to 5×, move it
  with one finger.

### Fixed
- Android: changing the font size in Android's settings while Cipherfilm was open made it close at the next tap.
- Android: after sharing photos to Cipherfilm, Back went through the screens open before instead of leaving the
  app; a share Cipherfilm can't read now says so in plain words instead of a technical error.
- Android: Favorites showed Unfavorite twice in the selection bar.
- Android: Delete album without a connection did nothing; it now says why.
- Android: Next on the keyboard after the e-mail goes to the password; Lock now no longer asks for the fingerprint
  at once (the phone may be in someone else's hand); "Not now" to fingerprint unlock is remembered instead of asked
  at every unlock; Sign out on the unlock screen asks first, like in Account.
- Android: the buttons of the Sign out and Turn off search dialogs ran out of the dialog with large text; they are
  stacked now.
- Android: TalkBack read setting switches without a name and photos by file name; switch rows now toggle as a whole
  and read their title and state, photos read "Photo" or "Video" and when they were taken.
- Mac: buttons that showed nothing under the pointer or while pressed now do: the viewer's icons and arrows, album
  covers, people, the faces of a person, the filmstrip, the album picker, the upload status and the primary buttons.
- Mac: text links (Sign out, Retry, Rename, Use another server) took the text colour and read as plain text; they are
  teal now and underline under the pointer.
- Mac: an error at the top of the library could only be dismissed by clicking it, with nothing saying so; it has a
  close button now.
- Mac: the menu-bar panel showed "Locked" and "Signed out" in the same teal as "Unlocked".
- Web: Select all on more than 500 photos and then Move to trash, Restore, Add to album or a favorite failed with
  "That didn't work". Big selections now go to the server in batches of 500.
- Web: uploads stopped because the server was gone (a restart, an update) said they would continue by themselves
  but only did on a network change; they now try again every 15 seconds.
- Web: notes like "Moved to the trash · Undo", "Added to album" and errors showed at the top of the page and were
  missed when it was scrolled; they now appear under the top bar wherever you are, notes go away after a few
  seconds, errors can be dismissed.
- Web: after closing the viewer, keyboard focus went nowhere; it now lands on the photo last shown. Confirmations
  (Empty trash, Delete forever, Delete album, delete a user) take the focus on their safe button; naming a person
  and renaming an album return it to the button.
- Web: fields that appear later (Rename album, the recovery-key password) didn't get the focus, so typing a name
  could trigger shortcuts such as S for select instead.
- Web: the year bar on the right covered the Select button and error notes; the last short row of a day was taller
  than the rows above it.
- Web: the tab title kept "Timeline" after signing out; the phone search box shows "Search" instead of a cut-off hint.
- Web: the selection bar stayed open on a page with nothing left to select (after unfavoriting the last favorite).
- Web: on phones the selection count shows as a number, so the bar with the new Favorite button still fits one row.
- Web admin: failed user actions (delete, disable, make admin, revoke invite) now say why instead of doing nothing;
  Copy link confirms with "Copied"; a user without a limit reads "4 MB used, no limit" instead of "4 MB of no limit".

## [1.7.3] - 2026-11-04

### Fixed
- Android: a backup that started in the app and went on after leaving it could hang until the app was opened again,
  at the first wait for a retry (React Native stops JS timers off screen); the next runs then didn't start either. A
  headless JS task now keeps the timers going while an upload runs, also in background runs.
- Android: a short network drop (changing networks, the VPN reconnecting) stopped the whole backup with "Can't reach
  the server" although the server was fine. Parts are now retried for about a minute and a half, a file twice more
  after 30 and 90 seconds, and reaching the server three times over half a minute; if it still fails, the backup
  tries again after three minutes instead of the next periodic run. The message shows when it happened.
- Mac: Settings at the bottom of the sidebar shows the same hover, pressed and keyboard-focus look as the other
  sidebar rows.

## [1.7.2] - 2026-11-04

### Added
- Release: the Mac app is attached to every release (`cipherfilm-mac-<version>.zip`, Apple silicon, macOS 15 or
  newer), built by the release workflow with the tag's version. It is not signed by Apple yet: the first start needs
  System Settings › Privacy & Security › Open Anyway.

## [1.7.1] - 2026-11-04

### Changed
- Web and Android: thumbnails in batches too. The tiles that ask within 15 ms go out in one request, newest first,
  tiles that scrolled away are skipped, and the same thumbnail is asked for once; the newest 400 are fetched ahead
  after the library loads. Against a server without the batch route they load one by one as before.

## [1.7.0] - 2026-11-04

### Changed
- Server: `POST /api/items/thumbs` returns up to 100 encrypted thumbnails in one response, so a grid needs one round
  trip instead of one per photo (the Mac app uses it; the old single route stays).
- Mac: thumbnails in batches, decoded off the main thread and fetched ahead; search indexing six photos at a time and
  on battery too, with fewer screen refreshes while it runs; uploads four at a time off the main thread; a Photo menu
  with shortcuts for the quick actions; Settings at the bottom of the sidebar; an upload icon that looks like upload.

### Added
- Web: who is in a photo. The details list every face the Android or Mac app found, with a face picture cropped in
  the browser and the person's name (a link to their photos) or "Add name"; a name someone already has joins them.
  A People page lists named people and groups not named yet; a person's page has Rename and Select all. Faces are
  grouped in a Web Worker with the apps' algorithm, so every device shows the same people; the web computes no vectors
  and, without index entries, says to turn on search in the Android or Mac app.
- Web: Select all on an album's page (and a person's), for the usual selection actions.
- Cipherfilm for macOS (`mac/`, docs/MAC.md): a native SwiftUI app for Apple silicon with the Android app's scope:
  sign in and unlock, timeline by day, viewer with originals, video playback decrypted in memory while it streams,
  favorites, albums, trash with restore, upload by drag and drop and file picker, search of what is in photos and of
  people (naming, merging, hiding, "not this person"), "Photos like this one".
- Mac: export to a folder, kept up to date on its own (or "Export Now"), by year and month or by album, everything,
  favorites or chosen albums. No duplicates: each photo is written once, the same photo uploaded twice becomes one
  file, files already in the folder are adopted, a layout change moves files. Items deleted in the library go to the
  macOS Trash if their copy is unchanged; files renamed or moved in the folder are left alone.
- Mac: unlock with Touch ID (a Secure Enclave key locks a copy of the master key; a new fingerprint turns it off).
- Mac: the server and account are shown on the sign-in and unlock screens, in the sidebar and in the menu bar.
- Mac: year scrubber and "Go to date"; an uploads panel with retry, pause and a queue that survives restarts; drag
  photos out into other apps and Share…; notifications when background work finishes; a person's faces can be picked
  and moved to another person.
- Mac: watched folders upload new photos and videos seconds after they appear, with item keys sealed to the account
  key (also while the library is locked); files the library has (name and size) are skipped.
- Mac: stays in the menu bar with the window closed and can open at login; it indexes the whole library for search
  and faces in the background (by default only on power). Everything can be turned on and off in Settings.
- Mac: the same crypto (checked against the web client's test vectors), the same models and index format as Android
  (vectors checked against the phone's entries: image cosine ≥ 0.998, faces found with the same boxes), libsodium
  1.0.22, ONNX Runtime 1.31.1.
- CI: a macOS job builds the Mac app with xcodebuild and runs its tests; the build is unsigned until signing secrets
  exist.
- Android: shake to lock and close. Two strong shakes lock the library, wipe decrypted images and shared copies, and
  close the app (also out of the recent apps), as some banking apps do in case the phone is grabbed. On by default;
  Account turns it off.
- Android: the photo's details list every face found in it, named or not, and "Add name" names it right there; the
  selection bar has "Select all" (all of a person's photos, an album, search results).
- Android and Mac: a face given to a person ("move to", or named from the photo's details) stays with that person
  even where the automatic grouping put it with someone else.
- Test server (`mobile/dev`): also answers at https://localhost:8443 for the Mac app.

### Fixed
- Server: adding to an album (and other multi-step writes) could fail with a server error while another device
  wrote at the same moment (for example while indexing): transactions now begin immediate and wait for the lock.
- Mac: Save Original saved nothing into folders macOS protects (Desktop, Documents, Downloads) and share did nothing
  visible while it prepared the file; both now write through the app's own staging folder, show what they are doing
  and say when something fails. Photos dragged in from the Photos app or a browser are kept until they are uploaded.
- Mac: a click opens a photo (a long press selects); the viewer has quick actions, a filmstrip and an info column
  that shows every face in the photo and names it there; "Select All" on a person's or an album's page; renaming a
  person reports when it couldn't be saved; ⌘Q keeps the app in the menu bar when it should keep running.
- Mac: a debug build with the test server's certificate set up refused every other server ("answers, but not like a
  Cipherfilm"); the test certificate now applies to the local test server only, and a certificate or name problem
  says so in plain words. Release builds were not affected.

## [1.6.2] - 2026-11-04

### Changed
- Android: the backup starts a few seconds after a photo or video is taken, not only about every 15 minutes. Android
  starts it when its photo library changes, also when the app is closed.
- Android: signing out deletes what the phone keeps for the account: the backup's settings, list and status, the
  search settings and the pinned public key, the session cookie and the cached library (as before). The automatic
  backup and background search stop. The search models stay; they hold nothing of anyone.
- Android: WorkManager 2.12.0.

### Fixed
- Android: turning the backup on (again, or after signing in again) with "also the ones already in these folders"
  could upload photos that were already in the library: the backup now learns what the library has before its first
  run.

## [1.6.1] - 2026-11-04

### Changed
- Android: uploads keep going until they are done (the automatic backup and files shared to Cipherfilm). A
  foreground service holds the app while they run, so leaving the app, locking the screen, swiping the notification
  away or swiping the app out of the recent apps no longer stops them. Before, Android froze the app seconds after it
  left the screen, and a background run stopped after eight minutes. Where Android doesn't allow the service (battery
  optimisation on), a run still stops after a few minutes and the next one goes on.
- Android: the APK is half the size (31 instead of 69 MB): its native libraries are stored compressed. Android
  unpacks them when installing.

### Fixed
- Android: opening the app could start two backup runs at once, which uploaded the same photos twice.
- Android: a backup that Android ended mid-way no longer shows "Backing up…" until the next run.

## [1.6.0] - 2026-11-03

### Added
- Android: search what's in your photos ("beach", "dog", "birthday cake"), on the phone, with Apple's MobileCLIP S2.
  One search box also understands names of people, years and months (English and German), "videos", "favorites",
  "screenshots", file names and cameras. "Photos like this one" from a photo's details.
- Android: people. Faces are found (OpenCV YuNet) and grouped by who they are (SFace) on the phone. Name people,
  join two groups ("same person as…"), take photos out ("not Anna"), hide someone. The people in a photo show in its
  details.
- Search is opt-in: the app asks once, Account › Search and people turns it on or off, with or without faces. The
  models (about 250 MB, open licenses) come from your own server, by default only over Wi-Fi, and are checked against
  SHA-256 values built into the app. Indexing runs while the app is open and, optionally, in the background (by
  default only while charging): new photos are indexed during the automatic backup. The results are encrypted (see
  docs/SEARCH.md), so the server never learns what photos show or who is in them, and other devices reuse them.
- Android: favorites. The heart in the viewer and in the selection bar; Favorites in Albums and in Search. Favorites
  are kept on the server, so all devices see them.
- Android: free up space. Photos and videos on the phone that are already safe in Cipherfilm (same name and size,
  upload finished) go to the phone's trash after Android's confirmation; optionally only older ones or some folders.
- Android: the backup's "only while charging" reads Android's plugged-in state, which some phones report more
  reliably than the battery's charging flag.
- Server: favorites, encrypted search index entries, an encrypted per-account people list, and the search models
  under `/api/models/` (shipped in the image; `MODELS_DIR`).

## [1.5.0] - 2026-11-03

### Added
- Android: automatic backup. New photos and videos in the folders you choose (Camera, Screenshots, WhatsApp
  Images, …) are encrypted on the phone and uploaded in the background, by default only on Wi-Fi, optionally only
  while charging. Each folder remembers its own progress; you choose whether photos already on the phone are
  included. Photos already in your library (same name and size) are skipped. A guided setup asks for photo access,
  photo locations, running in the background (battery optimisation) and notifications, shows what is still missing,
  and explains the extra battery rules of Samsung, Xiaomi and Huawei phones. A notification shows the progress and
  says when you need to sign in again; "Back up now" starts it at once.
- Android: the trash, under Albums. Restore photos or delete them for good.
- A second kind of item key: the background backup seals each new item key to the account's public key, so it can
  add photos without the master key and can never read any. The web app, the Android app, `cipherfilm-decrypt` and
  `cipherfilm-upload` all open both kinds; the server accepts both. See docs/CRYPTO.md.

### Fixed
- Android: release builds keep the classes WorkManager creates by reflection.

## [1.4.4] - 2026-11-03

### Added
- Android: albums. A new Albums tab shows every album with its newest photo; open one to see only its photos and
  swipe through them, rename or delete it, or remove photos from it. Selected photos can be added to an album from
  the library.
- Android: the photo viewer has Share, Add to album, Save and Trash (with Undo) at the bottom.
- Android: videos play in the app, with Android's own player (Media3): play, pause, seek, skip. The player reads
  the encrypted segments and decrypts them in memory as it plays; nothing decrypted is written to storage and no
  local server is involved. Playback pauses when the app goes to the background and stops when it locks.
- Dependabot now also watches the Android app, its native libraries and the Mac uploader.

### Changed
- Android: the library opens at once. The app keeps the server's encrypted copy of the list and the thumbnails on
  the phone (they open only with the key in memory, and are removed when you sign out), so a second start shows the
  grid without downloading it again. Up to 16 downloads run in parallel instead of 5, newest-on-screen first, and
  tiles scrolled past are skipped.
- Web: thumbnails are kept encrypted in the browser's storage between visits (deleted at sign-out), and twice as
  many load in parallel.
- Web: videos buffer three segments ahead instead of one, so playback starts and continues without stalls on a slow
  or distant connection.

### Fixed
- Android: while photos are selected, the selection actions replace the bottom navigation instead of sitting under
  it.

## [1.4.3] - 2026-11-03

### Security
- Android: locking, signing out or a session ending now forgets the decrypted library, its item keys, cached
  previews and shared copies; a list loaded for one account is never shown to another, and nothing that shows the
  library stays on screen once it is locked.
- Android: the automatic lock measures time away with a clock that can't be set back.
- Android: shared files waiting to be uploaded are dropped when you sign out, so they never land in another account.
- Android: a fresh folder for every share, so an app that got one photo can't later read a different one; the
  password salt length is checked before hashing.
- Server: a recovery-key change only goes through while the session and the password that authorised it are still
  current; every request body has a time limit, also when the server answers without reading it.
- Mac uploader: refuses weak password-hashing settings from a server, survives malformed HEIF metadata, and keeps
  control characters from file names out of its messages.

### Added
- `cipherfilm-upload`, a command-line uploader for macOS (`tools/upload`): point it at a folder and it encrypts every
  photo and video in it, subfolders included, and uploads them in the web app's format. Several files and parts go up
  at once, failed requests are retried, and an interrupted run continues where it stopped. Files already in the
  library are skipped. Thumbnails come from macOS itself (sips, QuickLook). Attached to releases for Apple silicon
  and Intel Macs.

## [1.4.2] - 2026-11-03

### Fixed
- Android: sharing to another app and Save to phone handed out empty files. Copies are now written completely, and a
  copy whose size doesn't match is never handed out.
- Android: the actions after selecting no longer scroll sideways; a long press vibrates like other apps.

### Changed
- The Android build in a release starts alongside the tests and reuses caches (NDK, libsodium, npm, Gradle).
- `mobile/dev`: a local throwaway instance for testing the app in the emulator; only unsigned test builds trust it.

## [1.4.1] - 2026-11-03

### Added
- Android: long-press a photo to select, as in Google Photos; then Share (to any app), Add to album, Save to phone
  (Pictures › Cipherfilm) or Trash, with Undo. Shared and saved copies are decrypted into a private folder that
  only the chosen app can read, and removed again afterwards.
- Android: screenshots and screen recordings of the app are blocked, and the app switcher shows the icon instead of
  the library.

### Fixed
- Android: the back arrow on the Account screen showed as a box.
- Android: the keyboard no longer opens by itself during setup, and an unreachable server reads "Can't connect to the
  server" without naming a VPN.
- Web: Account in the menu has a person icon instead of a sun.

## [1.4.0] - 2026-11-03

### Added
- Android app (`cipherfilm-android-<version>.apk` in each release): share photos and videos from any app, or pick
  them with the Upload button; they are encrypted on the phone with the same code as the web app and uploaded.
  Afterwards Android asks once whether to remove them from the phone. Unlock with fingerprint or face (the key stays
  in the phone's secure hardware), library with day headings and a full-screen viewer.
- New icon and logo: a photo print with a padlock.

### Changed
- Web: uploads show in a window in the lower right instead of above the library, with overall progress, speed and
  time left, and every file can be cancelled. Long imports list the files that matter now instead of thousands of rows.

## [1.3.2] - 2026-11-03

### Added
- `PUBLIC_HOSTS`: the name(s) the app is reached by. When set, requests for any other name are refused.

### Changed
- Request bodies must arrive in time (30 seconds for forms, 15 minutes per upload part), so slow clients cannot hold
  the server's handlers open.
- The Kopia overlay runs Kopia as the app's user with no extra capabilities; a short `kopia-perms` step sets the
  owner of Kopia's own volumes first.
- Dependabot pull requests are merged automatically only if the workflow itself set the `automerge` label.

### Fixed
- A sign-in whose password check overlapped a password change or recovery could keep a session.
- Uploads kept running after signing out; they now stop when the account that started them signs out.
- `fotocrypt.sh restore` writes its archive listings to a private temporary folder.

## [1.3.1] - 2026-11-03

### Changed
- The library and the trash are loaded in pages of 500, so a large library no longer needs one huge response.
- Each finished item now counts its encrypted metadata plus 4 KB toward the storage quota, and album entries are
  capped at 200,000 per account.

### Fixed
- A recovery started with the old recovery key can no longer finish after the key was replaced.
- An upload that failed while its item was being deleted could tie up a database connection; with several at once
  the server stopped answering.
- A thumbnail or preview that arrived after its upload was finished was kept on disk without counting toward the
  quota.
- Creating the first account or accepting an invite: a retry after a lost response could show recovery words that were
  never stored. A retry now sends the same keys again, and the app only reports success if the server holds them.
  After a recovery whose response was lost, the app checks the new recovery key itself, not only the new password.
- `scripts/restore.sh` accepts a backup without `blobs/` (taken before the first upload) and refuses to run over a
  restore that stopped half-way, whose data may only be in `.previous/`.
- `scripts/backup.sh` fails when the copy fails (a full disk, say) and leaves no archive that looks complete.
- Two backups at the same time (a cron job and the nightly timer) no longer share their work; the second one stops.
  An empty database never passes as a snapshot.
- `cipherfilm-decrypt` cleans control characters from all text it takes from the backup, errors included.
- The identity check in the git hooks fails closed when it cannot list the commits to check.

## [1.3.0] - 2026-11-03

### Fixed
- An upload retry whose connection broke deleted the part already stored while the server kept it listed as received;
  the app then reported the file as uploaded with a piece missing. A failed or wrong-size part now never replaces or
  removes what is stored, and finishing an upload checks that every part is on disk (a missing one is asked for again).
- "Delete forever" could empty the whole trash: a confirmation left open while the selection dropped to zero sent an
  empty list, which the server read as "everything". The server now needs the items named, the app sends exactly
  the ones shown, and the confirmation disappears when nothing is selected.
- A new recovery key (made in Account, after a recovery, or when an account is created) is now stored only after its
  words are on screen and "I've saved it" is ticked. Before, a lost response could leave a key that works but was
  never shown, with the old one already dead. A retry checks whether the first attempt went through.
- Restoring a backup purged its trash within seconds (the 30 days were counted from today). Restored trash now gets
  a fresh 30 days, and every session ends before the restored app serves anything.
- `scripts/restore.sh` moves the data it replaces to `.previous/` in the volume instead of deleting it, and stops if
  the app keeps running.
- The cleanup jobs no longer delete files when a database query fails, and recheck an item right before deleting it
  (an upload finished or an item restored in the meantime is kept).
- Two password changes at the same moment: the second is refused instead of silently replacing the first.
- After a password change whose response was lost, the page picks up the new settings, so the next try works.
- Quota counted a re-uploaded part twice after a failed retry.
- An unknown command (`/app something`) now fails instead of starting a second server on the same data.

### Changed
- After a recovery or a new recovery key, the app says that older backups still need the previous password or key.

## [1.2.0] - 2026-11-03

### Added
- Admin → Server shows the off-site backup: the last successful nightly run, and a warning on every admin page when
  the last run failed or none has succeeded for 36 hours (`/app backup-report`, called by `scripts/kopia-snapshot.sh`).
- `compose.kopia.yaml`: nightly off-site backups with Kopia (WebDAV/Nextcloud, S3, SFTP, ...), its UI only in the
  tailnet on port 8443; `scripts/kopia-snapshot.sh` and `docs/BACKUP-KOPIA.md` for setup and restore.
- `docs/SERVER-HARDENING.md`: locking down a fresh Debian 13 VPS (keys-only SSH, firewall, fail2ban, automatic
  updates, kernel settings) before Cipherfilm goes on it.

### Fixed
- The database snapshot for backups is written aside, checked with SQLite's integrity check, and only then replaces
  the previous one; a failed run keeps the old snapshot instead of leaving none.

## [1.1.1] - 2026-11-03

### Fixed
- A very long file name in the upload list made the whole page wider than a phone screen. The name is now cut
  off with an ellipsis.
- "Skip to content" moves focus to the content directly instead of through the address bar, which added a
  history entry the app reacted to.

### Changed
- Base images: distroless Debian 13 for the app image, Alpine 3.24 for the backup and restore helpers,
  Tailscale 1.104.4.
- Dependabot also watches the e2e test dependencies and the images in the compose files, and security
  alerts and security updates are on.
- README: current nginx `http2` syntax, Go 1.26 for building the decrypt tool, ready-made decrypt binaries on
  every release.

### Added
- `scripts/check-identity.sh` and git hooks in `.githooks` that refuse commits, tags and pushes under a real
  e-mail address; CI runs the same check on every push.

## [1.1.0] - 2026-11-02

### Added
- Search by capture date (year, month, day), camera, file type and album name, not only by file name. It runs in
  the browser over the decrypted metadata; the server never sees a search.
- Uploads hold up on phones and bad connections: the screen stays on while files upload, closing the tab asks
  first, a file stopped by a lost connection continues by itself when the connection is back, and after a reload
  the library lists unfinished uploads, which continue where they stopped when chosen again.
- `docs/MIGRATION.md`: moving an instance from the Mac setup to a server, or between servers.
- Dependency updates from Dependabot merge themselves after the full CI is green; major versions wait for a person.

### Changed
- The browser suite (Playwright), the plaintext leak check and an automated migration test (backup, restore on a
  new stack, sign in, decrypt offline) now run in CI on every push and before every release.
- `make e2e` uses its own stack (`compose.e2e.yaml`, app behind Caddy with HTTPS) and needs only Docker.
- Playwright 1.64, axe-core 4.14.

### Fixed
- Accessible names now contain the visible label (upload button, tiles without a preview, ZIP button on phones).
- The upload benchmark measured the test tool instead of the app. Real large uploads run at 127 to 197 MB/s
  (WebKit, Firefox); see `docs/UPLOAD-PERFORMANCE.md`.

## [1.0.0] - 2026-11-02

First stable release.

### Added
- End-to-end encrypted photo and video library: files, thumbnails, metadata and album names are encrypted
  in the browser; the server never sees keys or plaintext (see `docs/CRYPTO.md`).
- Invite-only accounts with an admin area: users, per-person storage limits and a default limit, role
  changes, server status, activity log. Recovery key per person.
- Timeline with justified rows and a year scrubber, albums, trash, search by file name, selection with
  range and multi-select, drag and drop, right-click quick actions and keyboard shortcuts.
- Lightbox with info panel and filmstrip; video streaming through a Service Worker; HEIC support.
- Parallel, resumable-by-file uploads with worker-based thumbnails.
- Offline decrypt tool (`cipherfilm-decrypt`) that reads the data folder or a backup directly, without the
  server, for macOS, Linux and Windows.
- Deployment overlays for Tailscale, your own reverse proxy and Caddy with automatic HTTPS.
- Multi-architecture container image (amd64, arm64) on `ghcr.io`, built with provenance and SBOM.

### Security
- Independent security audits of the server, the client crypto and the deployment; findings fixed
  (summary in `SECURITY.md`).
- Rate limiting with known-device handling, CSRF protection, `__Host-` cookies, strict CSP, read-only
  container with all capabilities dropped.
