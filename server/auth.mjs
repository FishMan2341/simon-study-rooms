import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// ---- passwords (scrypt) ----
export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

const DUMMY = hashPassword(randomBytes(12).toString("hex"));
/** Checks a password; with no stored hash it still does the work, so unknown usernames take as long as wrong passwords. */
export function checkPassword(password, stored) {
  const [, salt, hash] = (stored || DUMMY).split("$");
  const want = Buffer.from(hash, "base64");
  const got = scryptSync(String(password), Buffer.from(salt, "base64"), want.length);
  return timingSafeEqual(want, got) && Boolean(stored);
}

export const validUsername = (u) => typeof u === "string" && /^[a-z0-9._-]{2,32}$/.test(u);
export const passwordProblem = (p) =>
  typeof p !== "string" || p.length < 8 ? "Passwords need at least 8 characters." : p.length > 200 ? "That password is too long." : null;

// ---- signed session cookies ----
// The cookie carries {username, tokenVersion, expiry} plus an HMAC. Changing a password or deleting an account bumps
// tokenVersion, which signs that user out everywhere.
const b64 = (s) => Buffer.from(s).toString("base64url");

export function sessions(secret, days) {
  const mac = (s) => createHmac("sha256", secret).update(s).digest("base64url");
  return {
    maxAge: days * 86400,
    issue(user) {
      const body = b64(JSON.stringify({ u: user.username, v: user.tokenVersion || 0, exp: Date.now() + days * 864e5 }));
      return body + "." + mac(body);
    },
    read(token) {
      const [body, sig] = String(token || "").split(".");
      if (!body || !sig) return null;
      const want = Buffer.from(mac(body)), got = Buffer.from(sig);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
      try {
        const p = JSON.parse(Buffer.from(body, "base64url").toString());
        return p.exp > Date.now() ? p : null;
      } catch {
        return null;
      }
    },
  };
}

export const parseCookies = (header) =>
  Object.fromEntries(String(header || "").split(/;\s*/).filter(Boolean).map((c) => {
    const i = c.indexOf("=");
    return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
  }));

// ---- sign-in throttling: 10 failures per IP in 15 minutes locks that IP out for the rest of the window ----
export function loginLimiter({ max = 10, windowMs = 15 * 60_000 } = {}) {
  const hits = new Map();
  const entry = (ip) => {
    const e = hits.get(ip);
    if (e && Date.now() - e.start < windowMs) return e;
    const fresh = { start: Date.now(), fails: 0 };
    hits.set(ip, fresh);
    return fresh;
  };
  return {
    blocked: (ip) => entry(ip).fails >= max,
    fail: (ip) => { entry(ip).fails++; },
    clear: (ip) => hits.delete(ip),
  };
}
