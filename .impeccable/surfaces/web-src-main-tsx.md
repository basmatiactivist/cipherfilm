---
version: 1
slug: "web-src-main-tsx"
primary_target: "web/src/main.tsx"
related_targets: []
---

# Surface brief: signed-out and account flows

The design system is DESIGN.md ("Tinte und Papier"); this brief only says what these screens must do. Where the two
differ, DESIGN.md wins.

Scope: first-admin setup, invite acceptance with the recovery-key screen, sign-in (password, sign-in passkey, single
sign-on, connecting a phone with a QR code), unlock after a reload, recovery with the recovery key, password change.

## Job and audience
Family and friends (mixed tech comfort, phone and desktop alike) doing a rare task that must not go wrong. Success:
nobody loses data through a misunderstood screen; signing in and unlocking are quick.

## Look
Calm and trustworthy: the cream paper ground, a centred auth card (8px radius, 1px sand rule, no shadow) with a serif
title, system sans for everything else, and the one deep teal for the primary action and links. Brick only for errors
and irreversible steps. No second accent, no lock-on-dark-blue "security" look, no external fonts.

## What the UI must carry
The server cannot see photos; losing both the password and the recovery key loses the data. The recovery-key screen
shows the words numbered, offers copy, download and print, and gates Continue behind "I've saved it". Waiting while the
key is derived shows the loading badge and says why. Wrong credentials give one generic message.

## States
Deriving the key, wrong password, rate-limited (429), expired or used invite, a typo in the recovery words, network
failure, insecure context (not HTTPS). WCAG 2.2 AA, keyboard operable, 44px touch targets.
