# Deploying on Railway

## Why Railway rather than Vercel + Supabase

The heartbeat needs a process that's always running and wakes up every few seconds: it re-places holds every
4 min 45 s and retries failures within seconds. Railway runs this app as one long-lived Node process, so it works
as is.

Vercel functions only run when a request comes in, and Vercel Cron can't fire every few seconds, so the heartbeat
would need a separate scheduler. Supabase would only add a database this app doesn't need. Everything it stores fits
in one JSON file on a Railway volume.

## Steps

1. Put this folder in a GitHub repository (`.data-dev/` and `.env` are git-ignored).
2. In Railway: **New Project → Deploy from GitHub repo** and pick the repository. Railway detects Node from
   `package.json`, and `railway.json` sets the start command, the `/healthz` health check and **one replica**.
   Keep it at one replica: two copies would both hold the same rooms.
3. **Add a volume** to the service, mounted at `/data`. Without it, accounts and running slots are lost on every
   deploy.
4. **Variables** (see `.env.example`):
   - `DATA_DIR`: `/data`
   - `NODE_ENV`: `production`
   - Optional: `ADMIN_USERNAME` (default `admin`) and `ADMIN_PASSWORD`. Without a password, the first start prints
     a one-time password in the Deploy Logs: look for the line starting `[auth] created the first admin account`.
5. **Settings → Networking → Generate Domain**, or add your own domain (e.g. a subdomain of bylock.org) with the
   CNAME Railway shows you.
6. Open the site and sign in. Change the one-time password with **Accounts → Reset password** on your own account,
   then create the other accounts there.

## Running notes

- **Logs:** every hold, refresh, failure, cancel and account change is logged; see the service's **Deploy Logs** in
  Railway.
- **Redeploys:** running slots survive a redeploy. The new process releases each saved LibCal hold and places it
  again within a few seconds of starting.
- **Health check:** `GET /healthz` returns `{ok, slots, libcal}` and needs no sign-in.
- **Timing:** all timing (hold length, refresh, retry, give-up count, piece length, per-account limit) can be
  changed with the optional variables in `.env.example`.
