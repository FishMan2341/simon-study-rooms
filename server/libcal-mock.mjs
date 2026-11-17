// Offline stand-in for LibCal (LIBCAL_MODE=mock). Same interface as libcal.mjs, no network.
// Opening hours and existing bookings come from the real grids in data/fixtures. Holds behave like LibCal's:
// a hold blocks its cells for everyone, including a later attempt by the same server, until it's released or expires.
import { readFileSync } from "node:fs";
import { LibcalError } from "./libcal.mjs";
import { nyNow, toMin, weekday } from "./time.mjs";

function template(file) {
  const byRoom = new Map();
  for (const page of JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).pages)
    for (const s of page.slots) {
      if (!byRoom.has(s.itemId)) byRoom.set(s.itemId, []);
      byRoom.get(s.itemId).push({ start: s.start.slice(11, 16), end: s.end.slice(11, 16), free: !s.className });
    }
  return byRoom;
}

export function createMockLibcal({ holdMs }) {
  const WEEKDAY = template("../data/fixtures/libcal-grid-2026-11-18.json");
  const SATURDAY = template("../data/fixtures/libcal-grid-2026-11-21.json");
  const holds = new Map(); // session id → { eid, date, a, b, expires }
  let nextSession = 1000;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const heldAt = (eid, date, a, b) => {
    for (const [id, h] of holds) {
      if (h.expires <= Date.now()) { holds.delete(id); continue; }
      if (h.eid === eid && h.date === date && h.a < b && a < h.b) return true;
    }
    return false;
  };

  function cellsFor(date) {
    const now = nyNow();
    const byRoom = weekday(date) === 6 ? SATURDAY : WEEKDAY;
    const cells = [];
    for (const [eid, slots] of byRoom)
      for (const s of slots) {
        if (date === now.date && toMin(s.end) <= now.min) continue; // like LibCal, today starts at the current half hour
        cells.push({ eid, date, start: s.start, end: s.end, checksum: "mock",
          free: s.free && !heldAt(eid, date, toMin(s.start), toMin(s.end)) });
      }
    return cells;
  }

  return {
    mode: "mock",
    async grid(date) {
      await wait(120);
      return { windowEnd: false, cells: cellsFor(date) };
    },
    async hold({ eid, date, start, end }) {
      await wait(400);
      const mine = cellsFor(date).filter((c) => c.eid === eid && toMin(c.start) >= toMin(start) && toMin(c.end) <= toMin(end));
      if (!mine.some((c) => c.start === start)) throw new LibcalError(`${start} isn't bookable on this day`);
      if (!mine.some((c) => c.end === end)) throw new LibcalError(`LibCal won't hold this room until ${end}`);
      const taken = mine.filter((c) => !c.free).map((c) => `${c.start} is not available`);
      if (taken.length) throw new LibcalError(taken.slice(0, 3).join("; "));
      const id = String(nextSession++);
      holds.set(id, { eid, date, a: toMin(start), b: toMin(end), expires: Date.now() + holdMs });
      return { session: { id, cookies: {} }, heldUntil: Date.now() + holdMs };
    },
    async release(session) {
      await wait(80);
      return holds.delete(String(session?.id));
    },
  };
}
