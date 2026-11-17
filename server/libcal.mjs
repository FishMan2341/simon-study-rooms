// Talks to Simon's LibCal portal the same way its own page does (jQuery form posts, see docs/SPEC.md §5).
//
//   grid(date)          → every room's 30-minute cells for that day
//   hold(request)       → selects a room and time and submits it, which makes LibCal hold it for 5 minutes;
//                         returns the LibCal session so the hold can be released or replaced later
//   release(session)    → ends that LibCal session, freeing its hold right away
import { addDays, nyToEpoch, toMin } from "./time.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export class LibcalError extends Error {}

/** LibCal error messages are HTML fragments; reduce them to one line of text. */
export const plain = (html) => String(html ?? "")
  .replace(/<[^>]*>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/\s+/g, " ").trim();

/** jQuery's $.param: {add:{eid:1}, bookings:[{id:2}]} → add[eid]=1&bookings[0][id]=2 (empty arrays are left out). */
export function formEncode(obj) {
  const pairs = [];
  const walk = (key, v) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${key}[${x !== null && typeof x === "object" ? i : ""}]`, x));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(key ? `${key}[${k}]` : k, x);
    else pairs.push([key, v === null || v === undefined ? "" : String(v)]);
  };
  walk("", obj);
  return new URLSearchParams(pairs).toString();
}

class Jar {
  constructor(saved = {}) { this.cookies = { ...saved }; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join("; "); }
  take(res) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
      if (!name) continue;
      if (/max-age=0\b|expires=thu, 01[- ]jan[- ]1970/i.test(line) || value === "deleted") delete this.cookies[name];
      else this.cookies[name] = value;
    }
  }
}

const stamp = (s) => String(s).slice(0, 16); // "YYYY-MM-DD HH:mm"

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * Reads the email-step page LibCal returns after the times are submitted:
 *   the session id   – springySession.setId(104243113) / <input name="session" value="104243113">
 *   the hold's end   – "These times will be held for you until 1:40pm Tuesday, November 17, 2026." (to the minute)
 */
export function parseHoldReply(html) {
  const id = html.match(/springySession\.setId\(\s*["']?(\d+)/)?.[1] ?? html.match(/name=["']session["'][^>]*value=["'](\d+)/)?.[1] ?? null;
  const m = plain(html).match(/held for you until (\d{1,2}):(\d{2})\s*([ap]m)\s+\w+,\s+([a-z]+)\s+(\d{1,2}),\s+(\d{4})/i);
  const month = m ? MONTHS.indexOf(m[4].toLowerCase()) + 1 : 0;
  const heldUntil = month
    ? nyToEpoch(`${m[6]}-${String(month).padStart(2, "0")}-${m[5].padStart(2, "0")}`, ((+m[1] % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0)) * 60 + +m[2])
    : null;
  return { id, heldUntil };
}

export function createLibcal({ base, lid, gid }) {
  const referer = `${base}/spaces?lid=${lid}&gid=${gid}`; // LibCal answers 403 without it

  async function post(path, body, jar) {
    const res = await fetch(base + path, {
      method: "POST",
      headers: {
        "user-agent": UA,
        accept: "application/json, text/javascript, */*; q=0.01",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        origin: base,
        referer,
        ...(jar && Object.keys(jar.cookies).length ? { cookie: jar.header() } : {}),
      },
      body: formEncode(body),
      signal: AbortSignal.timeout(20_000),
    });
    jar?.take(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LibcalError(res.ok ? `LibCal sent an unexpected reply to ${path}` : `LibCal answered HTTP ${res.status}`);
    }
    if (!res.ok) throw new LibcalError(plain(json?.error) || `LibCal answered HTTP ${res.status}`);
    if (json?.error) throw new LibcalError(plain(json.error));
    return json;
  }

  async function grid(date, jar) {
    const j = await post("/spaces/availability/grid", {
      lid, gid, eid: -1, seat: 0, seatId: 0, zone: 0, start: date, end: addDays(date, 1), pageIndex: 0, pageSize: 18,
    }, jar);
    return {
      windowEnd: j.windowEnd === true,
      cells: (j.slots || []).map((s) => ({
        eid: s.itemId, date: s.start.slice(0, 10), start: s.start.slice(11, 16), end: s.end.slice(11, 16),
        free: !s.className, checksum: s.checksum,
      })),
    };
  }

  // The pending-booking list LibCal expects back on every request, in the shape its page sends.
  const pending = (bookings) => (bookings || []).map((b) => ({
    id: b.id, eid: b.eid, seat_id: b.seat_id ?? 0, gid: b.gid, lid: b.lid, start: stamp(b.start), end: stamp(b.end), checksum: b.checksum,
  }));

  /** Select `eid` from `start` to `end` on `date` and submit it, like a person reaching the email step. */
  async function hold({ eid, gid: roomGid, date, start, end }) {
    const jar = new Jar();
    const { cells } = await grid(date, jar);
    const mine = cells.filter((c) => c.eid === eid && c.date === date && toMin(c.start) >= toMin(start) && toMin(c.end) <= toMin(end));
    const first = mine.find((c) => c.start === start);
    if (!first) throw new LibcalError(`${start} isn't bookable on this day`);
    const taken = mine.filter((c) => !c.free).map((c) => `${c.start} is not available`);
    if (taken.length) throw new LibcalError(taken.slice(0, 3).join("; "));

    const view = { lid, gid, start: date, end: addDays(date, 1) };
    let r = await post("/spaces/availability/booking/add", {
      add: { eid, seat_id: 0, gid: roomGid, lid, start: `${date} ${start}`, checksum: first.checksum }, ...view,
    }, jar);
    let b = r.bookings?.find((x) => x.eid === eid);
    if (!b) throw new LibcalError("LibCal didn't add the room");

    // LibCal adds one 30-minute cell; stretch it to the end time from the options it offers.
    const want = `${date} ${end}`;
    if (stamp(b.end) !== want) {
      const i = (b.options || []).findIndex((o) => stamp(o) === want);
      if (i < 0) {
        const latest = b.options?.length ? stamp(b.options[b.options.length - 1]).slice(11) : stamp(b.end).slice(11);
        throw new LibcalError(`LibCal won't hold this room until ${end} (latest it offers is ${latest})`);
      }
      r = await post("/spaces/availability/booking/add", {
        update: { id: b.id, checksum: b.optionChecksums[i], end: b.options[i] }, ...view, bookings: pending(r.bookings),
      }, jar);
      b = r.bookings?.find((x) => x.eid === eid);
      if (!b || stamp(b.end) !== want) throw new LibcalError(`LibCal didn't extend the hold to ${end}`);
    }

    // Submitting the times is what the portal does before asking for an email; LibCal then holds them for 5 minutes.
    const t = await post("/ajax/space/times", {
      patron: "", patronHash: "", returnUrl: `/spaces?lid=${lid}&gid=${gid}`, bookings: pending(r.bookings), method: 11,
    }, jar);
    if (t.redirect) throw new LibcalError("LibCal asked for a sign-in instead of holding the time");
    const { id, heldUntil } = parseHoldReply(String(t.html || ""));
    return { session: { id, cookies: jar.cookies }, heldUntil };
  }

  /** Ends the LibCal session; its hold is freed immediately (LibCal answers {"success":true}). */
  async function release(session) {
    if (!session?.id) return false;
    const r = await post("/ajax/space/session/end", { session: session.id }, new Jar(session.cookies));
    return r?.success === true;
  }

  return { mode: "live", grid: (date) => grid(date), hold, release };
}
