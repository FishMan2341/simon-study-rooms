# Simon Study Rooms: how it works

Captured 2026-11-17 from the live site (simon.bylock.org, signed in as a non-admin user), its page source, and Simon's
public LibCal portal. Anything marked **(inferred)** comes from the front end's behavior and needs confirming against
the server code.

```
Browser (public/index.html)  ──/api/*──▶  simon.bylock.org server (behind Cloudflare)  ──▶  simon-rochester.libcal.com
   polls /api/me every 5 s                  caches the LibCal grid                         lid 1800 (Simon), 30 rooms
   polls /api/availability every 60 s       runs a heartbeat per booking slot              30-minute cells
                                            that keeps LibCal pending holds alive
```

## 1. Pages

| Path      | Who         | Source                 | Notes |
|-----------|-------------|------------------------|-------|
| `/login`  | public      | `public/login.html`    | Posts to `/api/login`, then `location.replace("/")`. "Accounts are created by an admin." |
| `/`       | signed in   | `public/index.html`    | The whole app: one HTML file with about 24 KB of inline JS, no framework, no external assets. |
| `/admin`  | admins only | `public/admin.html`    | Linked as "Accounts" in the header when `user.isAdmin`. The original wasn't captured; this one is new. |

Signed out: every page answers `302 → /login`, and every `/api/*` answers `401 {"error":"Sign in first"}`. The front
end treats any 401 as "go to /login". Cloudflare's Rocket Loader rewrote the `<script>` tags on the live site. The
copies in `public/` have that rewrite removed.

## 2. API contract

The front end's `api(path, body)` helper sends `GET` when there's no body and `POST` with JSON otherwise. Errors come
back as `{"error": "<message>"}` with a non-2xx status, and the UI shows that message as is.

| Method | Path                       | Body / query                                         | Returns |
|--------|----------------------------|------------------------------------------------------|---------|
| POST   | `/api/login`               | `{username, password}`                               | sets the session cookie; `{error}` on failure |
| POST   | `/api/logout`              | `{}`                                                 | clears the session |
| GET    | `/api/me`                  | none                                                 | `Me` |
| GET    | `/api/availability`        | `?date=YYYY-MM-DD` (optional, defaults to today), `&fresh=1` skips the cache | `Availability` |
| POST   | `/api/slots`               | `{eid, date:"YYYY-MM-DD", start:"HH:MM", end:"HH:MM"}` | `{slots: Slot[]}` (the caller's slots after the add) |
| POST   | `/api/slots/:id/cancel`    | `{}`                                                 | anything 2xx |
| GET    | `/api/admin/users`         | none (admins only)                                   | `{users:[{username, isAdmin, createdAt, lastLoginAt, running}]}` |
| POST   | `/api/admin/users`         | `{username, password, isAdmin}`                      | `{users}` |
| POST   | `/api/admin/users/:u/password` | `{password}` (signs that user out everywhere)    | `{users}` |
| POST   | `/api/admin/users/:u/admin`    | `{isAdmin}` (the last admin can't be demoted)    | `{users}` |
| POST   | `/api/admin/users/:u/delete`   | `{}` (cancels their slots; not yourself)         | `{users}` |
| GET    | `/healthz`                 | none (no sign-in)                                    | `{ok, slots, libcal}` |

```ts
type Me = {
  user: { username: string; isAdmin: boolean };
  limits: { chunkMinutes: number /* 180 */; maxSlots: number /* 5 */ };
  slots: Slot[];          // this user's running slots
  others: Slot[];         // other users' running slots (with `owner`); only used in the admin "Everyone" view
  failed: FailedSlot[];   // reported for about an hour after a slot fails (see the comment in index.html)
};

type Slot = {
  id: number;
  eid: number; room: string;           // LibCal space id + display name ("405A")
  date: string; start: string; end: string;   // "YYYY-MM-DD", "HH:MM", "HH:MM"
  currentStart?: string;               // moves forward as time passes ("now from 2pm")
  owner?: string;                      // set on `others`
  heartbeat?: { at: number /* ms epoch */; ok: boolean; message?: string };
  nextRunAt?: number;                  // ms epoch of the next heartbeat
  fails: number; maxFails: number;     // consecutive failures, giving up at maxFails (10)
  chunks: { start: string; end: string; state: ChunkState; message?: string }[];
};
type ChunkState = "held" | "failing" | "gave-up" | "waiting" | "idle" | "done";
//  UI labels:      held     retrying    gave up    waiting   nothing left  done

type FailedSlot = {
  id: number; room: string; date: string; start: string; end: string;
  endReason: string;                   // e.g. "Gave up after 10 failed attempts in a row"
  endedAt: number;                     // ms epoch
  heartbeat?: { message?: string };    // e.g. "12:00 is not available; 12:30 is not available"
};

type Availability = {
  date: string; today: string;         // "YYYY-MM-DD", in America/New_York
  now: string;                         // "HH:MM", in America/New_York
  fetchedAt: number;                   // ms epoch of the LibCal fetch behind this data
  stale: boolean;                      // served from cache after a failed refresh (dot turns amber)
  windowEnd: boolean;                  // LibCal says this is the last bookable day
  rooms: {
    eid: number; gid: number; name: string; area: string; capacity: number;
    thumbnail: string; url: string;
    slots: { start: string; end: string; free: boolean }[];   // 30-min cells; today's start at the current half hour
  }[];
};
```

## 3. Front-end behavior (from `public/index.html`)

**Timers**
- `loadMe()` every 5 s, plus once 1.5 s and once 6 s after starting a slot, so the first heartbeat shows up quickly.
- `load(date, quiet)` every 60 s.
- A 1 s ticker updates "Updated Xs ago", the heartbeat "ago" labels and the "next in …" countdowns.

**Heartbeat → refresh:** `loadMe()` fingerprints the `id:heartbeat.at` of every slot (yours and `others`) on the day
being shown. If that changes, it reloads availability with `fresh=1`, so the grid reflects the hold that was just
placed.

**Picking a time:** the first tap on a cell sets an anchor. A second tap on the same row stretches the selection, and
the From/To menus adjust it. The pick bar warns when:
- the time is already past
- part of the range is booked ("attempts will fail until it frees up")
- it overlaps one of your slots
- the range is longer than `chunkMinutes` ("Held as N pieces … each heartbeat places N holds")

"Start booking slot" sends `POST /api/slots`.

**Bookings panel:** each running slot shows its last heartbeat (✓ or ✗, how long ago, the message), the countdown to
the next one, `fails of maxFails` while retrying, per-chunk chips when there's more than one chunk, and Show and Cancel
buttons. Admins get a Mine/Everyone toggle.

**Failures:** server-reported failures are merged into `localStorage["simon-rooms:failed:<username>"]` and stay until
dismissed. Dismissed ones are remembered for a day so the server's report can't bring them back. That's why the
Oct 29 failures were still showing 457 hours later.

**Grid:** columns run from the earliest slot hour to the latest across all rooms. Busy and past cells are dimmed. The
red now-line only shows on today. Your running slots draw as a pulsing striped bar (no pulse with reduced motion).
Filters: area, capacity (1–4, 5–6, 7–10, 11+), "Free now only" (today only). Light and dark themes come from
`prefers-color-scheme`.

## 4. Server behavior (implemented in `server/`)

- **Auth (`auth.mjs`):** accounts are made by an admin; there is no sign-up.
  - Passwords are hashed with scrypt.
  - The session cookie is HMAC-signed, `HttpOnly` and `SameSite=Lax` (`Secure` in production), and lasts 7 days.
    It carries a per-user `tokenVersion`, so a password reset or delete signs that user out everywhere.
  - Sign-in is throttled to 10 failures per IP and 20 per username per 15 minutes.
  - POSTs from another origin are refused.
- **Availability cache (`index.mjs`):** one LibCal grid request per date returns all 30 rooms. It's cached for 60 s;
  `fresh=1` refetches if the cache is more than 3 s old. On a LibCal error it serves the last copy with `stale: true`.
  A hold change marks that date's cache as old.
- **Heartbeat (`heartbeat.mjs`):** each slot is split into chunks of at most `chunkMinutes` (180). Each chunk keeps
  its own LibCal hold in its own LibCal session.
  1. **Hold:** fetch the grid (for the checksum) → `booking/add` the start cell → `booking/add` update to stretch it
     to the chunk's end → `/ajax/space/times`. That last call is the step where LibCal asks for an email, and it
     holds the whole range for 5 minutes. The email form is never submitted.
  2. **Refresh** after `REFRESH_SECONDS` (285), or 15 s before the "held for you until" time if that's sooner:
     release the previous hold with `/ajax/space/session/end`, then hold again. The room is unheld for about a
     second. If LibCal gave no session id, the server can't release early; it waits until the hold lapses and
     re-holds about 0.5 s later.
  3. **Done:** as time passes, today's chunks start from the current half hour (`currentStart`). A chunk whose time
     has passed is released and marked `done`. When every chunk is done, the slot ends quietly.
  - **Failures:** a failed hold is retried every `RETRY_SECONDS` (30). Failures in the first seconds after replacing
    our own hold don't count. After `MAX_FAILS` (10) in a row the chunk gives up. When no chunk is still trying, the
    slot ends as failed ("Gave up after 10 failed attempts in a row") and is reported for an hour.
  - **Cancel** (yours, or any slot as an admin) ends the slot and releases every hold at once. A hold that LibCal
    confirms after the cancel is released straight away.
  - **Restarts:** slots, including their LibCal session cookies and ids, are saved to `DATA_DIR/store.json`. After a
    restart, every hold is released and placed again.
- **Limits:** 5 running slots per account. A new slot can't overlap any running slot on the same room and day.
- **Timing:** everything is adjustable through environment variables (`.env.example`).

## 5. LibCal reference (Simon, `lid=1800`)

- **Portal:** `https://simon-rochester.libcal.com/spaces?lid=1800&gid=0`. Timezone `America/New_York`.
- **Rooms:** 30, listed in `data/rooms.json`. Groups (`gid`) are 8731 Gleason 1st, 3058 Gleason 3rd, 8724 Schlegel
  1st, 3056 Schlegel 3rd, 5471 Schlegel 4th and 5259 EMBA only.
- **Hours seen:**
  - Weekdays 07:00–21:30. Today's grid starts at the current half hour.
  - Saturday 07:00–17:00.
  - The booking window covers at least 7 days ahead (`windowEnd` was false on Nov 24).
- **Date-time format** (`phpDateTimeFormat`): `YYYY-MM-DD HH:mm`.
- **Requests:** all are `POST` with form encoding (jQuery `$.ajax` with `data: {...}`, so nested objects become
  `add[eid]=…`, `bookings[0][id]=…`). The browser also sends `X-Requested-With: XMLHttpRequest`. The LibCal session
  cookie ties pending bookings to a session.

| Endpoint | Fields | Response |
|----------|--------|----------|
| `/spaces/availability/grid` | `lid, gid, eid=-1, seat=0, seatId=0, zone=0, filters, start=YYYY-MM-DD, end=YYYY-MM-DD (exclusive), bookings[], pageIndex, pageSize=18` (paging only applies to seats; spaces always return every room) | `{slots:[{start, end, itemId, checksum, className?}], bookings, isPreCreatedBooking, windowEnd}`. A `className` (e.g. `s-lc-eq-checkout`) means unavailable, none means free. Anonymous access works. Samples are in `data/fixtures/`. |
| `/spaces/availability/booking/add` | **add a cell:** `add[eid], add[seat_id], add[gid], add[lid], add[start]="YYYY-MM-DD HH:mm", add[checksum]` + `lid, gid, start, end` (view range) + `bookings[]` (current pending) | `{bookings:[{id, eid, seat_id, gid, lid, cost, checksum, name, start, end, options[], optionSelected, optionChecksums[]}], limitIssues, gridUpdateData?}` or `{error, isRefreshRequired?}` |
| (same) | **extend the end:** `update[id], update[checksum]=optionChecksums[i], update[end]=options[i]` + view range + `bookings[]` | same |
| (same) | **remove:** `removeId` + view range + `bookings[]` | same |
| `/ajax/space/times` | `patron, patronHash, returnUrl, bookings[], method=11` | `{html}`: the email-step page. Submitting here holds the times for 5 minutes. This is the heartbeat's call. (`{redirect}` would mean a sign-in is required; Simon doesn't ask for one.) |
| `/ajax/space/session/end` | `session` | `{"success":true}`. Frees that session's hold immediately (confirmed live). The portal calls it on page unload. |
| `/ajax/space/book` | the email form | Completes a real booking. This tool never calls it. |

`bookings[]` entries are `{id, eid, seat_id, gid, lid, start, end, checksum}`, echoed back from the previous
`booking/add` response.

## 6. Confirmed with a live hold (2026-11-17)

One real hold was placed: 404A, Sat Nov 21 15:00–16:00, at 13:34:59. It was released 14 s later. The raw replies
are in `data/fixtures/live-hold/`, and `npm test` replays them through `server/libcal.mjs`.

1. **No sign-in needed:** `/ajax/space/times` returned the email-step page (`{html}`), not a `redirect`. LibCal set
   no cookies at any step; the hold is tied only to the session id.
2. **Session id:** it appears in the page twice, as `springySession.setId(104243113)` and as
   `<input name="session" value="104243113">`.
3. **Hold length:** the page says "These times will be held for you until 1:40pm Tuesday, November 17, 2026", which
   is 5 minutes after the request, to the minute. The server reads this time and refreshes at whichever comes first:
   `REFRESH_SECONDS`, or 15 s before that time.
4. **Others see it as taken:** while held, an anonymous grid request showed both cells as `s-lc-eq-checkout`, the
   same class as a real booking.
5. **Release is immediate:** `/ajax/space/session/end` with `session=104243113` answered `{"success":true}`, and the
   next anonymous grid request showed both cells free.
6. **The email form** (`#s-lc-eq-bform`) posts to `/ajax/space/book`. It is never submitted.
7. **Booking length:** after adding 15:00, LibCal offered end times 15:30–17:00 (Saturday closing). It may offer
   longer on weekdays, up to its per-booking maximum.
