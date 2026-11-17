# Simon Study Rooms

A password-protected tool for admins and testing. It shows Simon's LibCal study rooms live and keeps chosen times
held on LibCal with a 5-minute heartbeat.

How a booking slot works:
1. Pick a room and a time on the grid and press **Start booking slot**.
2. The server selects the same room and time on Simon's LibCal portal and submits it, which is the step where
   LibCal asks for an email. LibCal then holds the whole time for 5 minutes.
3. Every 4 min 45 s the server releases that hold and submits it again, so there is never a stretch where the
   hold has run out.
4. This repeats until the time has passed. **Cancel** stops the heartbeat and releases the hold on LibCal at once.

Selections longer than 3 hours are held in 3-hour pieces, one LibCal hold each. A piece that can't be held (for
example, someone already booked that time) is retried every 30 s. After 10 failures in a row it gives up, and the
slot is reported as failed.

```
server/index.mjs        HTTP server: pages, sign-in, API, admin API
server/heartbeat.mjs    the hold / refresh / release loop
server/libcal.mjs       talks to simon-rochester.libcal.com like its own page does
server/libcal-mock.mjs  offline stand-in for LibCal (LIBCAL_MODE=mock)
server/auth.mjs         scrypt passwords, signed session cookies, sign-in throttling
server/store.mjs        one JSON file in DATA_DIR (accounts, running slots, recent failures)
public/                 index.html (rooms grid), login.html, admin.html (accounts)
data/rooms.json         the 30 Simon rooms; data/fixtures/ has real LibCal grids for the mock
docs/SPEC.md            API contract, LibCal requests, heartbeat details
docs/DEPLOY.md          putting it on Railway
```

## Run it locally

You need Node 22 or newer. There are no packages to install.

```bash
npm run dev
```

Open http://localhost:8788 and sign in as `admin` with the one-time password the first start prints in the terminal
(delete `.data-dev/` to start over). Dev mode uses the offline LibCal stand-in with a 30-second hold, so you can
watch holds refresh. Nothing is sent to LibCal.

`npm test` replays real LibCal replies (from one live test hold, in `data/fixtures/live-hold/`) through the LibCal
client, again without network access.

To run against the real LibCal locally, set `DATA_DIR` (and optionally `ADMIN_USERNAME` / `ADMIN_PASSWORD`), then:

```bash
npm start
```

LibCal requests go through Tor, so a Tor daemon must be listening at `127.0.0.1:9050` (or set `TOR_SOCKS` to its
`host:port`). On Railway, the `Dockerfile` runs Tor in the same container; see `docs/DEPLOY.md`.

## Accounts

There's no public sign-up. The first time the server starts with no accounts, it creates an admin
(`ADMIN_USERNAME`, default `admin`). Its password is `ADMIN_PASSWORD` if set; otherwise a one-time password is
printed once in the log, and you should change it after signing in. After that, admins manage everyone on
**Accounts** (`/admin`): add or delete
accounts, reset passwords (which signs that person out everywhere), and grant or remove admin. Admins also see
everyone's running slots and can cancel them.

## Deploy

Railway: see [docs/DEPLOY.md](docs/DEPLOY.md).
