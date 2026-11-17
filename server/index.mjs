// Simon Study Rooms server: serves the pages and the API in docs/SPEC.md §2, and runs the heartbeat.
//   npm start            live LibCal
//   npm run dev          offline LibCal stand-in, settings from .env.dev
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { config } from "./config.mjs";
import { openStore } from "./store.mjs";
import { checkPassword, hashPassword, loginLimiter, parseCookies, passwordProblem, sessions, validUsername } from "./auth.mjs";
import { createLibcal } from "./libcal.mjs";
import { createMockLibcal } from "./libcal-mock.mjs";
import { createHeartbeat } from "./heartbeat.mjs";
import { addDays, hhmm, isDate, isTime, nyNow, toMin } from "./time.mjs";

const log = (...a) => console.log(new Date().toISOString(), ...a);
const file = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const PAGES = { index: file("public/index.html"), login: file("public/login.html"), admin: file("public/admin.html") };
const ROOMS = JSON.parse(file("data/rooms.json"));

// ---- state ----
const store = openStore(config.dataDir);
const { data, save } = store;
if (!data.secret) { data.secret = randomBytes(32).toString("base64url"); save(); }
const auth = sessions(config.sessionSecret || data.secret, config.sessionDays);
const limiter = loginLimiter(); // per IP
const accountLimiter = loginLimiter({ max: 20 }); // per username, against guessing from many IPs

// First start with no accounts: create the first admin. Without ADMIN_PASSWORD, a one-time password is generated
// and printed to the log once; sign in with it and change it on the Accounts page.
if (!data.users.length) {
  const username = (config.adminUsername || "admin").toLowerCase();
  const password = config.adminPassword || randomBytes(12).toString("base64url");
  if (!validUsername(username) || passwordProblem(password)) throw new Error("ADMIN_USERNAME/ADMIN_PASSWORD aren't valid (2–32 of a-z 0-9 . _ -, and 8+ characters)");
  data.users.push({ username, hash: hashPassword(password), isAdmin: true, tokenVersion: 0, createdAt: Date.now() });
  save();
  log(config.adminPassword
    ? `[auth] created the first admin account "${username}"`
    : `[auth] created the first admin account "${username}" with one-time password ${password} (sign in, then change it on the Accounts page)`);
}

// LibCal requests go out through the local Tor daemon's SOCKS5 port. TOR_SOCKS=host:port points elsewhere; TOR_SOCKS=off connects directly.
// An empty TOR_SOCKS keeps the default, so a blank setting never turns Tor off.
const torSocks = process.env.TOR_SOCKS?.trim() || "127.0.0.1:9050";
const libcal = config.libcalMode === "mock" ? createMockLibcal(config) : createLibcal({ ...config.libcal, socks: torSocks === "off" ? null : torSocks });
const availabilityCache = new Map(); // date → { at, grid, stale, pending }
const heartbeat = createHeartbeat({ store, libcal, config, log, onHoldChange: (date) => {
  const e = availabilityCache.get(date);
  if (e) e.at = 0;
} });

// ---- availability ----
async function availability(date, fresh) {
  const now = nyNow();
  let e = availabilityCache.get(date);
  const age = e ? Date.now() - e.at : Infinity;
  if (!e || age > config.cacheMs || (fresh && age > 3000)) {
    if (!e?.pending) {
      const pending = libcal.grid(date).then(
        (grid) => availabilityCache.set(date, { at: Date.now(), grid, stale: false }),
        (err) => {
          log(`[libcal] grid ${date} failed: ${err.message}`);
          const old = availabilityCache.get(date);
          if (!old?.grid) { availabilityCache.delete(date); throw err; }
          Object.assign(old, { stale: true, pending: null });
        });
      availabilityCache.set(date, { ...(e || {}), pending });
    }
    await availabilityCache.get(date).pending;
    e = availabilityCache.get(date);
  }
  const byRoom = new Map();
  for (const c of e.grid.cells) {
    if (c.date !== date || (date === now.date && toMin(c.end) <= now.min)) continue;
    if (!byRoom.has(c.eid)) byRoom.set(c.eid, []);
    byRoom.get(c.eid).push({ start: c.start, end: c.end, free: c.free });
  }
  return {
    date, today: now.date, now: hhmm(now.min), fetchedAt: e.at, stale: Boolean(e.stale), windowEnd: e.grid.windowEnd,
    rooms: ROOMS.map(({ lid, ...r }) => ({ ...r, slots: (byRoom.get(r.eid) || []).sort((a, b) => toMin(a.start) - toMin(b.start)) })),
  };
}

// ---- slots ----
function slotProblem(user, { eid, date, start, end }) {
  const now = nyNow();
  const room = ROOMS.find((r) => r.eid === eid);
  if (!room) return "Pick a room from the grid.";
  if (!isDate(date) || date < now.date || date > addDays(now.date, config.bookDays - 1)) return "Pick a day in the next week.";
  if (!isTime(start) || !isTime(end) || toMin(start) % 30 || toMin(end) % 30) return "Times must be on the half hour.";
  if (toMin(end) <= toMin(start)) return "End must be after start.";
  if (date === now.date && toMin(end) <= now.min) return "That time has already passed.";
  if (data.slots.filter((s) => s.owner === user.username).length >= config.maxSlots) return `You can run at most ${config.maxSlots} booking slots.`;
  const clash = data.slots.find((s) => s.eid === eid && s.date === date && toMin(s.start) < toMin(end) && toMin(start) < toMin(s.end));
  if (clash) return `That overlaps ${clash.owner === user.username ? "your" : clash.owner + "'s"} running slot on ${clash.room} (${clash.start}–${clash.end}).`;
  return null;
}

function me(user) {
  return {
    user: { username: user.username, isAdmin: user.isAdmin },
    limits: { chunkMinutes: config.chunkMinutes, maxSlots: config.maxSlots },
    slots: data.slots.filter((s) => s.owner === user.username).map((s) => heartbeat.view(s, false)),
    others: user.isAdmin ? data.slots.filter((s) => s.owner !== user.username).map((s) => heartbeat.view(s, true)) : [],
    failed: data.failed.filter((f) => f.owner === user.username).map(({ owner, ...f }) => f),
  };
}

// ---- accounts (admin) ----
const publicUser = (u) => ({ username: u.username, isAdmin: u.isAdmin, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null,
  running: data.slots.filter((s) => s.owner === u.username).length });
const otherAdmins = (u) => data.users.some((x) => x.isAdmin && x.username !== u.username);

async function adminRoute(req, res, me, path) {
  if (path === "/api/admin/users" && req.method === "GET") return send(res, 200, { users: data.users.map(publicUser) });
  if (path === "/api/admin/users" && req.method === "POST") {
    const { username, password, isAdmin } = await readBody(req);
    const name = String(username || "").trim().toLowerCase();
    if (!validUsername(name)) return send(res, 400, { error: "Usernames are 2–32 characters: letters, numbers, . _ -" });
    if (data.users.some((u) => u.username === name)) return send(res, 400, { error: "That username is taken." });
    const bad = passwordProblem(password);
    if (bad) return send(res, 400, { error: bad });
    data.users.push({ username: name, hash: hashPassword(password), isAdmin: Boolean(isAdmin), tokenVersion: 0, createdAt: Date.now() });
    save();
    log(`[auth] ${me.username} created account "${name}"${isAdmin ? " (admin)" : ""}`);
    return send(res, 200, { users: data.users.map(publicUser) });
  }
  const m = path.match(/^\/api\/admin\/users\/([^/]+)\/(password|admin|delete)$/);
  if (!m || req.method !== "POST") return send(res, 404, { error: "Not found" });
  const target = data.users.find((u) => u.username === decodeURIComponent(m[1]));
  if (!target) return send(res, 404, { error: "No such account." });
  const body = await readBody(req);
  if (m[2] === "password") {
    const bad = passwordProblem(body.password);
    if (bad) return send(res, 400, { error: bad });
    Object.assign(target, { hash: hashPassword(body.password), tokenVersion: (target.tokenVersion || 0) + 1 });
    log(`[auth] ${me.username} reset the password for "${target.username}"`);
  } else if (m[2] === "admin") {
    if (!body.isAdmin && !otherAdmins(target)) return send(res, 400, { error: "There has to be at least one admin." });
    target.isAdmin = Boolean(body.isAdmin);
  } else {
    if (target.username === me.username) return send(res, 400, { error: "You can't delete your own account." });
    for (const s of data.slots.filter((x) => x.owner === target.username)) await heartbeat.cancel(s);
    data.users.splice(data.users.indexOf(target), 1);
    log(`[auth] ${me.username} deleted account "${target.username}"`);
  }
  save();
  return send(res, 200, { users: data.users.map(publicUser) });
}

// ---- http plumbing ----
const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  ...(config.production ? { "strict-transport-security": "max-age=31536000" } : {}),
};
function send(res, status, body, headers = {}) {
  const json = typeof body !== "string";
  res.writeHead(status, { ...SECURITY, "content-type": json ? "application/json; charset=utf-8" : "text/html; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(json ? JSON.stringify(body) : body);
}
const redirect = (res, to) => send(res, 302, "", { location: to });
function readBody(req) {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (d) => { s += d; if (s.length > 20_000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
  });
}
const cookieAttrs = `Path=/; HttpOnly; SameSite=Lax${config.production ? "; Secure" : ""}`;
// Railway's proxy adds the caller's address last; earlier entries can be made up by the caller.
const clientIp = (req) => String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.socket.remoteAddress;

function currentUser(req) {
  const p = auth.read(parseCookies(req.headers.cookie).sid);
  const u = p && data.users.find((x) => x.username === p.u);
  return u && (u.tokenVersion || 0) === p.v ? u : null;
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;

  // State-changing requests must come from this site (the cookie is SameSite=Lax too).
  if (req.method === "POST" && req.headers.origin) {
    let host = null;
    try { host = new URL(req.headers.origin).host; } catch {}
    if (host !== req.headers.host) return send(res, 403, { error: "Cross-site request refused" });
  }

  if (path === "/healthz") return send(res, 200, { ok: true, slots: data.slots.length, libcal: libcal.mode });
  const user = currentUser(req);

  if (path === "/login") return user ? redirect(res, "/") : send(res, 200, PAGES.login);
  if (path === "/api/login" && req.method === "POST") {
    const { username, password } = await readBody(req);
    const name = String(username || "").trim().toLowerCase();
    const ip = clientIp(req), keys = [`ip:${ip}`, `user:${name}`];
    if (limiter.blocked(keys[0]) || accountLimiter.blocked(keys[1])) return send(res, 429, { error: "Too many attempts. Try again in a few minutes." });
    const u = data.users.find((x) => x.username === name);
    if (!checkPassword(password, u?.hash)) {
      limiter.fail(keys[0]);
      accountLimiter.fail(keys[1]);
      return send(res, 401, { error: "Wrong username or password." });
    }
    limiter.clear(keys[0]);
    accountLimiter.clear(keys[1]);
    u.lastLoginAt = Date.now();
    save();
    return send(res, 200, { ok: true }, { "set-cookie": `sid=${auth.issue(u)}; ${cookieAttrs}; Max-Age=${auth.maxAge}` });
  }

  if (!user) return path.startsWith("/api/") ? send(res, 401, { error: "Sign in first" }) : redirect(res, "/login");

  if (path === "/") return send(res, 200, PAGES.index);
  if (path === "/admin") return user.isAdmin ? send(res, 200, PAGES.admin) : redirect(res, "/");
  if (path === "/api/logout" && req.method === "POST") return send(res, 200, { ok: true }, { "set-cookie": `sid=; ${cookieAttrs}; Max-Age=0` });
  if (path === "/api/me") return send(res, 200, me(user));
  if (path === "/api/availability") {
    const today = nyNow().date, date = url.searchParams.get("date") || today;
    if (!isDate(date) || date < today || date > addDays(today, config.bookDays - 1)) return send(res, 400, { error: "Pick a day in the next week." });
    try {
      return send(res, 200, await availability(date, url.searchParams.get("fresh") === "1"));
    } catch (e) {
      return send(res, 502, { error: `Couldn't reach LibCal: ${e.message}` });
    }
  }
  if (path === "/api/slots" && req.method === "POST") {
    const body = await readBody(req);
    const want = { eid: Number(body.eid), date: body.date, start: body.start, end: body.end };
    const problem = slotProblem(user, want);
    if (problem) return send(res, 400, { error: problem });
    heartbeat.create({ owner: user.username, room: ROOMS.find((r) => r.eid === want.eid), ...want });
    return send(res, 200, { slots: me(user).slots });
  }
  const cancel = path.match(/^\/api\/slots\/(\d+)\/cancel$/);
  if (cancel && req.method === "POST") {
    const s = data.slots.find((x) => x.id === +cancel[1] && (x.owner === user.username || user.isAdmin));
    if (!s) return send(res, 404, { error: "That booking slot isn't running." });
    await heartbeat.cancel(s);
    log(`[slot] ${s.id} cancelled by ${user.username}`);
    return send(res, 200, { ok: true });
  }
  if (path.startsWith("/api/admin/")) return user.isAdmin ? adminRoute(req, res, user, path) : send(res, 403, { error: "Admins only." });
  return send(res, 404, path.startsWith("/api/") ? { error: "Not found" } : "<p>Not found. <a href=\"/\">Back</a></p>");
}

const server = createServer((req, res) => handle(req, res).catch((e) => {
  log(`[http] ${req.method} ${req.url}: ${e.stack || e.message}`);
  if (!res.headersSent) send(res, 500, { error: "Something went wrong on the server." });
}));
server.listen(config.port, () => {
  log(`Simon Study Rooms on :${config.port} — LibCal ${libcal.mode}, data in ${store.file}`);
  heartbeat.start();
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => {
  // Holds stay in place across a restart; the next process releases and re-places them from the saved sessions.
  save();
  server.close();
  process.exit(0);
});
