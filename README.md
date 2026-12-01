# Our Investing — Jordan & Jordan's Board

A private, simple investing app for Jordan South and Jordan Moore. Not
a product, not for sale. It presents like a real investing app: what we
have, ways to invest, and the plays we're in.

Merlin's bot works two books on Alpaca (paper: start $30,000, goal
$300,000; live: start $100, goal $1,000; its bet sizes climb a 4-step
ladder internally). This app is the board: cash and open plays up top,
play ideas to approve, the trade log — and on every open play, each
player calls **UP** (it climbs) or **DOWN**. When a play closes, the
scoreboard settles the picks.

**This is PAPER.** Practice money, real prices. No real dollar is in the
connected account, and this app cannot place orders — it only displays
state the bot pushes to it and records picks.

## Run it

```bash
npm install
npm start            # http://localhost:3000
```

Environment:

| Var | Meaning |
| --- | --- |
| `PORT` | Port to listen on (default 3000) |
| `DATA_DIR` | Where game + picks JSON live (default `./data`) |
| `SYNC_SECRET` | Shared secret the bot must send to `POST /api/sync` |

On first boot the app seeds each book from `seed/` — snapshots of the
bot's real state (`~/workspace/business/alpaca-bot/state/` for paper,
`state-live/` for live). After that, synced state wins.

## Two books — PAPER ⇄ LIVE

One app, two completely separate games:

| Book | Game | Money |
| --- | --- | --- |
| **paper** | $30,000 → $300,000 | practice money, real prices |
| **live** | $100 → $1,000 | **real money** |

The toggle at the top of the board switches books; **every** section
follows — stack, steps, open plays and their brain cards, Merlin's
diary, picks, the picks scoreboard, and the play-idea inbox. LIVE wears
a red banner and red accents so the two can never be confused. The
choice is remembered per browser (localStorage — a view preference
only; all game data stays on the server).

**Look & wording (Dec 1, 2026):** the board is white and black with
green accents — calm, roomy, big tap targets — because one of the two
players is a total beginner. The LIVE book is the one exception: its
banner, borders, badges, and even its “Work your magic” button stay
red. Player-facing words are plain on purpose: a proposal is a **play
idea**, “est. cost” is **Costs**, “max loss” is
**Most we can lose**, and each book opens with a one-line orientation
(paper: *“Practice money, real prices — nothing here can hurt us…”*;
live: *“Our real $100. Every play here needs both of you to say yes
first.”*). API and bot field names are unchanged — this is display
text only.

**De-gamed reframe (Dec 1, 2026, later):** Jordan's call — it should
work like a real investing app, simpler, less-is-more. The app is now
named **Our Investing** (page titles, header, PWA manifest, push
titles). The board leads with **💰 What we have** — Cash to invest /
In open plays / Total, big and plain — and the goal is one quiet muted
line under it (“Goal: $300,000”); the progress bar, the Steps ladder
section, the “Step 1 of 4” card bit, the STEP PLAY tag, and all
challenge wording are GONE from the UI (the bot's internal sizing is
unchanged). Play ideas live under **💼 Ways to invest**; a card from a
hunt carries a simple tag from its risk level — **🔥 Aggressive**
(fences) · **⚖️ Middle** (balanced) · **🛟 Steady** (steady), derived
from the stored `risk` field or the flavor in its origin/reason; no
flavor, no tag. The YES button reads **Try it** (the NO button, the
both-yes rule, and the “Work your magic” release flow are unchanged).
A “Ways we play” strategy panel was built and then CUT before shipping
on Jordan's less-is-more call — it is not in the app.

**Appearance — Light / Dark / Auto (Dec 1, 2026):** both pages (board
and sign-in) carry an iPhone-style segmented control — **Light · Dark ·
Auto**, captioned *“Auto follows your phone.”* Light is the white /
black / green theme above. Dark is a true dark variant: near-black
page, softened card surfaces and borders, white text, the **same green
accents**, and the LIVE book's red REAL MONEY treatment stays red in
both themes. Auto follows the phone's own setting
(`prefers-color-scheme`) and switches live if the phone flips while
the page is open. The choice is stored per device in localStorage
(`ig-appearance` — a view preference only, like the book toggle), a
first visit defaults to **Auto**, and a tiny inline script in each
page's `<head>` resolves and applies the theme before first paint, so
there is never a flash of the wrong one.

**Taps answer instantly:** every action (picks, YES/NO votes, the
magic tap, hunt buttons, the book toggle) paints its result
optimistically the moment it's tapped, then reconciles with the
server's answer; a failed call rolls the paint back and shows a plain
error note. No action ever reloads the page — everything is fetch +
targeted re-render, and the hunt panel flips to “Merlin is hunting…”
from the hunt POST's own response, not a later poll.

Nothing leaks across books: each book has its own state file
(`data/game-paper.json`, `data/game-live.json`), picks are recorded
per book, proposals carry their book, and pick settling happens inside
the book the state belongs to. The proposals inbox shows the selected
book's proposals — and raises a red flag on the board if the *other*
book has a play waiting, so a live proposal is never missed while
you're looking at paper. (An install from before books keeps its old
`game.json`: it becomes the paper book untouched on first boot.)

The header's **“See it at Alpaca ↗”** button follows the toggle —
display only, opens the Alpaca dashboard in a new tab, and wears the
red REAL MONEY styling on the live book. Both books point at
https://app.alpaca.markets (verified live; the dashboard carries
Alpaca's own paper/live switcher) — `paper.alpaca.markets` was checked
on 2026-12-01 and did not resolve/connect sanely, so it is not linked.
The app makes no Alpaca API calls and never holds brokerage keys.

## Sign-in (two players, nobody else)

The board sits behind a sign-in page. There are exactly two accounts —
**Jordan** and **Jordan Moore** — and **no password is seeded anywhere**:
nothing in this repo, the seed, or the code can sign anybody in.

**First run — each player sets their own password:**

1. Open the app. You're sent to `/login`, which shows one card per player.
2. While your account has no password, your card says **“set your
   password.”** Choose a password (6+ characters) and confirm it. You're
   signed in on the spot, and that setup door closes for your account
   for good.
3. Jordan and Jordan Moore each do this for their own account, on their
   own device, whenever they first show up — the two setups are
   independent, and neither player ever sees or sets the other's.

From then on it's ordinary password sign-in. Passwords are stored only
in `DATA_DIR/users.json` as **scrypt hashes with per-user salts** (Node's
built-in `crypto`) — never in plain text, never in the repo. Signing in
sets an httpOnly session cookie; sessions live server-side in
`DATA_DIR/sessions.json` with a 30-day expiry, so a signed-in browser
stays signed in across server restarts. A signed-in player can change
their password from the board (**Change my password** — current password
required). There is no password-reset flow: forget it and the fix is to
delete that player's entry from `users.json` on the server, which
re-opens their one-time setup.

Picks are personal now: the board shows both players' calls side by
side, but the pick buttons only exist under **your** name — a pick is
recorded under whoever is signed in, and the request never names a
player.

## The sync interface (how the bot feeds the board)

```
POST /api/sync
Header: x-sync-secret: <SYNC_SECRET>
Body: {
  "book": "paper" | "live",        // optional — absent means "paper"
  "state": { ...the bot's state.json object... },
  "trades_text": "...the bot's trades.md, one '- ...' line per entry..."
}
```

A sync lands **only** in its book: the other book's state, trades, and
pick settling are untouched.

(`trades` as an array of strings also works.) The sync replaces the app's
copy of the game state and trade log, then settles any picks whose
positions have closed. A pick's outcome is read only from facts in the
payload — the state `closed` entries or a SELL/CLOSE log line with a
dollar figure. No facts, no settlement: the pick sits at
"awaiting result" instead of the app inventing a price.

Other endpoints:

- `GET /api/state` — everything the board renders: game, trades, picks,
  scoreboard, and `me` (the signed-in player). Requires a session.
- `POST /api/picks` — `{ "position_id": "...", "pick": "UP" | "DOWN" }`,
  session required. The pick is recorded under the signed-in player.
  One live pick per player per position; posting again changes the call.
- `GET /api/auth/status` — `{ me, players: [{ name, has_password }] }`;
  drives the login page's sign-in vs. set-your-password cards.
- `POST /api/auth/setup` — `{ player, password }`; only works while that
  player has no password set (first run), then signs them in.
- `POST /api/auth/login` — `{ player, password }`; sets the session cookie.
- `POST /api/auth/logout` — ends the session.
- `POST /api/auth/change-password` — `{ current_password, new_password }`,
  session required.
- `POST /api/sync` is the one door with no session: it's the bot's, and
  the `x-sync-secret` header is its only key, exactly as before.

## Proposals — the bot asks first

Jordan's rule: **the bot makes an informed choice and asks permission in
the app.** It may only trade a play after permission here — and
permission is a flow, not a vote count. The board's **“Ways to invest”**
inbox holds the proposals; finished ones move to **“Decided —
the Trust Trail”** and stay visible forever. (These yes/no votes are NOT
the UP/DOWN picks on open plays — different thing entirely.)

**THE FLOW**

1. **Pending** — the proposal lands; both players vote **YES — run this
   play** or **NO — kill it**.
2. **Ready** — *both* players said yes. Still not released: the card
   shows a big **“✨ Work your magic, Merlin”** button. Either signed-in
   player may tap it.
3. **Released** — the magic tap happened. This is the *only* state the
   bot trades on. The trust trail records who tapped it and when.
- **Denied** the moment *either* player says no — at any point before
  release, including at ready.
- **Expired** when the deadline passes while pending *or* ready —
  silence is a no.
- Once released / denied / expired, the state is **final**; later taps
  don't move it.
- **The loop closes on the card:** once the bot's synced state for that
  book shows an open position stamped with the proposal's id, the
  released card adds **“▶ BECAME A REAL PLAY”** with the position's
  instrument + cost; if a closed entry ever carries the same id and its
  realized P&L, the card instead reads **“▶ PLAYED — made $X / lost
  $X.”** Display only, read from synced facts — no facts, the card just
  stays plain RELEASED. (The bot stamps `proposal_id` on open positions
  at buy time; its closed entries don't carry one yet.)

**The bot's side of the contract** (same `x-sync-secret` key as sync):

```
POST /api/proposals
Body: { id, book: "paper" | "live", title, instrument,
        mode: "day" | "swing", rung (number | null),
        est_cost, max_loss,
        spot, day_change_pct, price_history, underlying_name,
                  // optional display fields (numbers / number[] /
                  // string): when present, the card's top becomes a
                  // brokerage-style stock page — company name + ticker
                  // big, current price + today's change (green/red),
                  // a clean sparkline of the daily closes, then a
                  // stats grid (strike, end date, Costs, Most we can
                  // lose, open interest when parseable/present).
                  // Absent → the card falls back to its plain header.
                  // Display only — never used by any decision.
        what_it_is, cost_dollars, max_loss_dollars,
        sell_if_drops, sell_if_rises, sell_by, honest_take,
        gear, risk, // optional "plain breakdown" fields (strings /
                  // numbers; gear is "scalp" or absent; risk is
                  // "steady" | "balanced" | "fences" when the play came
                  // from a hunt — it drives the card's simple tag):
                  // when any of the text fields is present, the card gains a
                  // tight breakdown block — what the play is in one
                  // plain line, “The buy: ≈$…”, Most we can lose, then
                  // “The sale:” grouping exactly when Merlin sells it
                  // (If it drops / If it rises / Sold by, with the
                  // percents AND the dollar translations), and one
                  // honest line. Nothing more — no heading, no extras.
                  // The buy / most-we-can-lose rows fall back to
                  // est_cost / max_loss when the dedicated fields
                  // are absent. No breakdown fields → no block; the
                  // card keeps its plain form. The same field names on
                  // an open position (via state sync) render the same
                  // block on the position card. Display only.
        origin,   // optional: where this play came from, shown on the
                  // card (e.g. a Find-a-play hunt — see below)
        reason,   // the informed-choice writeup: catalyst + why this
                  // contract (strike distance, open interest, spread)
        exits,    // the watcher rules for this play, in plain words
        expires_at }   // ISO deadline for the decision
→ stored PENDING with empty approvals. A duplicate id replaces
  nothing and returns the existing proposal.

GET /api/proposals/:id/decision
→ { id, status: "pending" | "ready" | "released" | "denied" | "expired",
    approvals: [player names], denied_by: name | null,
    released_by: name | null }
  The bot polls this before trading: "released" is the ONLY go.
  "ready" (both yeses in) is not enough — nobody trades until a player
  taps the magic button.
```

Players act via `POST /api/proposals/:id/act` with
`{ "action": "approve" | "deny" | "release" }` — session required,
recorded under the signed-in player only (a `player` field in the
request is ignored). `release` is the “Work your magic” tap and only
works from **ready**. Saying yes to a play approves its stated exits:
once released, the watcher sells on them without asking again.

## Find a play — ask the brain to hunt

The board's **“🔍 Find a Play”** panel (it follows the PAPER ⇄ LIVE
toggle — hunts are per book) lets either player send the bot hunting
with a risk flavor:

- **Steady** — closest to the money, more time on the clock; the
  calmest options the bot will look at.
- **Balanced** — the bot's standard discipline.
- **Swing for the fences** — further out, faster, spicier; still never
  more at risk than the play's cost.

Tapping one files a hunt under the signed-in player. **One open hunt
per book at a time** — a second tap while one is out gets a polite
refusal. The panel then shows “Merlin is hunting…” until the bot
reports back:

- **Found** — the bot filed a normal proposal into the approval inbox
  (the full yes/yes/magic-tap flow still applies — a hunt never trades
  anything by itself). The proposal's reason and its `origin` line say
  where it came from: *“Found by the Find-a-play hunt · Risk: Balanced
  · Asked by Jordan Moore.”*
- **Nothing** — the bot looked, nothing passed its filters, and it
  stood down. The panel shows “No play found — the brain stood down”
  with the bot's note. An honest nothing is a result, not an error.

Hunts live in `DATA_DIR/hunts.json` as
`{ id, book, risk, requested_by, requested_at, status, result_note,
proposal_id, resolved_at }` with `status` one of
`"hunting" | "found" | "nothing"`; a closed hunt is final.

Endpoints:

- `POST /api/hunts` — session required. Body
  `{ book, risk: "steady" | "balanced" | "fences" }`; recorded under
  the signed-in player. `409` while a hunt is already open in that book.
- `GET /api/hunts` — session required; all hunts, both books.
  (`GET /api/state?book=…` also carries that book's hunts — it's what
  the panel renders from.)
- `GET /api/hunts/pending` — the bot's door (`x-sync-secret`): every
  open hunt, both books.
- `POST /api/hunts/:id/result` — the bot's door (`x-sync-secret`).
  Body `{ status: "found" | "nothing", note, proposal_id? }`; closes
  the hunt with the bot's note (and the proposal it filed, when found).

## Player notifications — the bell

When one player acts, the **other** player hears about it (never the
actor — no notifying yourself). A bell in the board header shows an
unread-count badge; tapping it opens the list (newest first) and marks
everything read, clearing the badge. One bell covers both books; every
entry is labeled **📄 PAPER** (green) or **🔴 LIVE** (red) and stamped
in America/Chicago time. The board's 30-second refresh also refreshes
the badge.

What earns a notification:

- **YES** on a play idea — *“Jordan tapped YES on PLTR $220 call ·
  PAPER — still needs your yes”* (if it was the second yes: *“both
  yeses are in! It just needs the magic tap.”*)
- **NO** — *“… said NO to … — that play is dead”*
- **Release** (the magic tap) — *“… released … — it's going in”*
- **A pick** (new call or a changed mind; re-tapping the same call is
  silent) — *“Jordan called UP · makes money on PLTR $220 call · PAPER”*
- **A hunt starts** — *“Jordan Moore started a hunt: Swing for the
  fences · LIVE”*
- **A hunt comes home** — goes to the player who did *not* start it:
  *“The hunt found one: NVDA $160 call · PAPER — it's in your inbox”*
  or *“The hunt stood down: <the brain's note, trimmed> · LIVE”*

Notifications are a **side effect only**: they are created after the
action's own write, inside a fail-soft wrapper, so a notification
problem can never block or break a vote, pick, release, or hunt.
Decided-final `409`s create nothing. Entries live in
`DATA_DIR/notifications.json` as `{ id, to, from, book, text,
created_at, read }`, capped at the newest **100 per player**.

Endpoints (session required, always your own):

- `GET /api/notifications` — `{ notifications (newest first), unread, me }`
- `POST /api/notifications/read` — marks all of yours read.

## Real phone notifications — Web Push & the iPhone path

The same words that land in the bell also go out as **real phone
notifications** (Web Push) to the other player's subscribed devices.

**The iOS rule that shapes everything:** Apple only allows Web Push
for a site **added to the Home Screen** (iOS 16.4+). So the app is an
installable PWA:

- `GET /manifest.webmanifest` — name “Our Investing”, standalone
  display, white theme/background (the light theme), 192/512 icons.
- `GET /sw.js` — a **push-only** service worker (root scope). It has a
  pass-through fetch handler for installability and deliberately
  **caches nothing**: a stale board would be a trust failure.
  `push` → `showNotification` (title “Our Investing”, body = the
  bell text, book in `data`); `notificationclick` → focuses/opens the
  app at `/?book=<book>` (the board honors that param).
- Icons (`/icons/icon-192.png`, `/icons/icon-512.png`,
  `/icons/apple-touch-icon.png`) are **generated in memory by the
  server** (stdlib zlib PNG encoder — green chart bars on near-black),
  so no binary files ever enter the repo.
- Both pages carry the manifest link + `apple-mobile-web-app-*` tags.

**The beginner path** (also on the board's help card, word for word):
*On iPhone: 1) Open this page in Safari 2) Tap Share, then “Add to
Home Screen” 3) Open the app from its new icon 4) Tap “Turn on
notifications” and choose Allow. That's it — new plays and taps will
buzz your phone like a text.*

The **“Turn on notifications”** button sits in the board header by the
bell. The whole subscribe flow runs from that tap (iOS demands a user
gesture): register the service worker → `Notification.requestPermission`
→ `pushManager.subscribe` with the server's VAPID public key → `POST
/api/push/subscribe`. The button hides once this device is subscribed;
if permission was denied it becomes the note *“Notifications are off
for this app — iPhone Settings → Notifications → Our Investing →
Allow”*.

**Server side:**

- The `web-push` package does the VAPID JWT + RFC 8291 payload
  encryption (no hand-rolled crypto).
- **VAPID keys live only in Railway env vars — never in the repo:**
  `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
  (a `mailto:` contact). Generate a pair once with
  `node -e "console.log(require('web-push').generateVAPIDKeys())"`.
  Without the vars, push is simply off: the bell keeps working and
  `GET /api/push/vapid-public-key` answers `503` so the board can
  explain instead of failing.
- Subscriptions live in `DATA_DIR/push-subscriptions.json` as
  `{ player, endpoint, keys: { p256dh, auth }, created_at }` — a player
  can have several devices; a subscription is always stored under the
  **signed-in** player (a `player` field in the request is ignored).
- `POST /api/push/subscribe` / `POST /api/push/unsubscribe` — session
  required, own devices only.
- Delivery is fire-and-forget from inside notification creation; a
  push failure never blocks the action behind it. Push services that
  answer **404/410** mark a dead subscription, which is deleted on the
  spot.

**Proof (test batteries, `/tmp/ig/`):** the API battery points a test
subscription at a local HTTPS stub push service and asserts a POST
arrives with an `aes128gcm`-encrypted body and a `vapid` Authorization
header; a stub that answers 410 sees exactly one attempt before the
subscription cleans itself up; a spoofed `player` field in the
subscribe body still lands under the signer-in only.

## The road to live

1. **Deploy (Jordan's clicks — the repo carries `railway.json` with the
   start command; Railway sets `PORT` itself):**
   1. railway.app → **New Project** → **Deploy from GitHub repo** →
      pick **jordans-collab/investing-game** (connect GitHub first if
      it asks).
   2. Open the new service → **Variables** → add two:
      `SYNC_SECRET` = the exact value in
      `~/workspace/business/investing-game-app/.env.local` (Merlin has
      it — it is never committed), and `DATA_DIR` = `/data`.
   3. Service → **Settings** → **Volumes** → **New Volume** → mount
      path `/data`, 1 GB. **Do not skip this:** without the volume,
      passwords, picks, and game state reset on every redeploy.
   4. Service → **Settings** → **Networking** → **Generate Domain** —
      that's the public `*.up.railway.app` address.
   5. Open the address: each player sets their own password on first
      sign-in (see “Sign-in” above), and the board is live.
2. **Bot hookup (next build):** the bot gets a small push step that POSTs
   its state + trade log to `/api/sync` after every move, so the board is
   never stale.
3. **Real money (later, locked):** the sign-in page has landed (see
   “Sign-in” above) — two accounts, passwords each player sets
   themselves. Live trading stays behind its own separate lock: the
   bot's live endpoint refuses to start without an explicit confirm,
   and real money moves only on Jordan's word.
