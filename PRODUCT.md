# Product

<!-- impeccable:product-schema 1 -->

## Platform

web (plus a native Android app that shares its design tokens; DESIGN.md)

## Stack

Decided in PLAN.md: Go + SQLite server, Preact + TypeScript + Vite client, libsodium (WASM), plain CSS, self-hosted assets only (strict CSP, no CDNs or external fonts). Android: Expo / React Native with a Kotlin module (`mobile/`).

## Users

The admin (the owner, technical) plus a small circle of family members and friends the admin invites. Mixed tech comfort. Used about equally on phones and on desktop. Each person has a fully private library; since 2.16.0 albums can be shared with people on the same server, and albums or a few photos by link (docs/SHARING.md).

## Product Purpose

A small self-hosted photo and video gallery with end-to-end encryption: everything is encrypted in the browser before upload and the server stores only ciphertext. Success: people can keep, browse and download their originals privately, without the server operator or admin being able to see anything.

## Positioning

Private by construction rather than by policy: the server never holds a key that can decrypt, not even for the admin. The cost is honest and visible: lose both password and recovery key and the data is gone.

## Operating Context

Runs behind any HTTPS reverse proxy the operator picks: a public site, or private over Tailscale Serve with no open ports (docs/SELF-HOSTING.md). Invite-only: the admin creates an invite link and hands it over manually. No email is ever sent. Originals (JPEG, PNG, WebP, HEIC, MP4/MOV) are stored unchanged. About 100 GB expected. UI language: English (the Android app also German).

## Capabilities and Constraints

Setup and auth flows: one-time first-admin setup (token printed in container logs), invite acceptance, login, recovery with the recovery key, password change. Recovery key is shown once with copy, download and print and an "I've saved it" confirmation. Built since: chunked upload, timeline by capture date, albums, favorites, lightbox, video, ZIP download, trash (30 days), admin user management, devices, on-device search and people (computed by the Android app), account self-deletion, two-step sign-in with passkeys, a map, On this day, trips and year recaps, turning and cropping, archive and locked folder, a storage and backup overview, duplicates, Free up space on Android, shared albums and share links with block and report, sign-in passkeys, single sign-on, connecting a phone with a QR code, comments and hearts, partner sharing, memories and slideshows, collages, background upload with a switch for roaming, and a photo/video filter. The full list is the README's feature list.
Constraints: crypto APIs need a secure context; no inline scripts or third-party origins; no custom crypto; the UI must say plainly that lost password plus lost recovery key means lost data.

## Brand Commitments

Name: "Cipherfilm". Voice: calm and plain; friendly and direct, no jargon, serious and blunt only where data loss is possible.

## Evidence on Hand

The app icon and logo (design/icon/). No real photos or testimonials. Do not fabricate any.

## Product Principles

1. Honesty over reassurance: say plainly what is and is not protected, and what cannot be recovered.
2. Plain language first; technical detail is available but never required.
3. The photos are the interface: chrome stays out of the way once someone is signed in.
4. Fail loudly and safely: tampered or undecryptable items are never displayed, and the user is told why in plain words.
5. Equal care for phone and desktop.

## Accessibility & Inclusion

No product-specific standard established; default to WCAG 2.2 AA, keyboard-operable flows, and large touch targets for phone users.
