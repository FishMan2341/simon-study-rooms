// The heartbeat. A booking slot is one room, one day, a start and an end, split into chunks of at most
// CHUNK_MINUTES. Each chunk keeps its own LibCal hold:
//
//   1. select the same room and time on LibCal and submit it → LibCal holds it for 5 minutes
//   2. shortly before those 5 minutes run out, release that hold and submit again (REFRESH_SECONDS)
//   3. repeat until the chunk's time has passed; then the chunk is done, and the slot ends when all are done
//
// A failed attempt is retried every RETRY_SECONDS; after MAX_FAILS failures in a row the chunk gives up, and once no
// chunk is left trying, the slot ends and is reported as failed. Cancelling releases every hold at once.
import { hhmm, nyNow, toMin } from "./time.mjs";

export function createHeartbeat({ store, libcal, config, log = console.log, onHoldChange = () => {} }) {
  const { data, save } = store;
  const running = new Set(); // slot ids being worked on right now
  const ACTIVE = new Set(["waiting", "held", "failing"]);

  const split = (start, end) => {
    const chunks = [];
    for (let a = toMin(start); a < toMin(end); a += config.chunkMinutes)
      chunks.push({ start: hhmm(a), end: hhmm(Math.min(a + config.chunkMinutes, toMin(end))) });
    return chunks;
  };

  /** Where the still-to-come part of a chunk starts right now (LibCal only offers cells from the current half hour on). */
  function remaining(slot, c) {
    const now = nyNow();
    if (slot.date < now.date) return null;
    const from = slot.date === now.date ? Math.max(toMin(c.start), Math.floor(now.min / 30) * 30) : toMin(c.start);
    return from < toMin(c.end) ? from : null;
  }

  async function releaseChunk(slot, c) {
    const session = c.session;
    c.session = null;
    if (!session) return;
    try {
      await libcal.release(session);
    } catch (e) {
      log(`[hold] slot ${slot.id} ${slot.room}: couldn't release LibCal session ${session.id}: ${e.message}`);
    }
  }

  async function beatChunk(slot, c) {
    const from = remaining(slot, c);
    if (from === null) {
      await releaseChunk(slot, c);
      Object.assign(c, { state: "done", message: undefined, nextRunAt: null });
      return null;
    }
    // Our own previous hold would block the new one, so free it first; the room is unheld for about a second.
    const wasHeld = c.state === "held";
    await releaseChunk(slot, c);
    const at = Date.now();
    try {
      const r = await libcal.hold({ eid: slot.eid, gid: slot.gid, date: slot.date, start: hhmm(from), end: c.end });
      if (slot.cancelled) { // cancelled while LibCal was answering: don't leave the new hold behind
        await libcal.release(r.session).catch(() => {});
        return null;
      }
      // LibCal states the hold's end to the minute; never count on more than HOLD_MINUTES, and refresh at least 15 s early.
      const heldUntil = Math.min(r.heldUntil || Infinity, at + config.holdMs);
      // Without a session id the hold can't be released early, so place the next one just after this one lapses.
      Object.assign(c, { state: "held", message: undefined, fails: 0, session: r.session, heldUntil,
        nextRunAt: r.session.id ? Math.max(at + 5_000, Math.min(at + config.refreshMs, heldUntil - 15_000)) : heldUntil + 500 });
      if (!r.session.id) log(`[hold] slot ${slot.id}: LibCal didn't return a session id, so the next refresh waits for this hold to expire`);
      log(`[hold] slot ${slot.id} ${slot.room} ${slot.date} ${hhmm(from)}–${c.end} held`);
      return { ok: true };
    } catch (e) {
      // Right after replacing our own hold, LibCal may still count the old one (e.g. if it couldn't be released).
      // Keep retrying every 2 s until it would have expired anyway, without counting those as failures.
      const grace = wasHeld || (c.heldUntil && Date.now() < c.heldUntil + 15_000);
      if (!grace) c.fails = (c.fails || 0) + 1;
      const gaveUp = c.fails >= config.maxFails;
      Object.assign(c, { state: gaveUp ? "gave-up" : "failing", message: e.message,
        nextRunAt: gaveUp ? null : Date.now() + (grace ? 2_000 : config.retryMs) });
      log(`[hold] slot ${slot.id} ${slot.room} ${slot.date} ${hhmm(from)}–${c.end} ${grace ? "not placed yet, retrying" : `failed (${c.fails}/${config.maxFails})`}: ${e.message}`);
      return { ok: false, message: e.message };
    }
  }

  async function beatSlot(slot) {
    const results = [];
    for (const c of slot.chunks) {
      if (slot.cancelled) return;
      if (!ACTIVE.has(c.state)) continue;
      const due = c.nextRunAt !== null && c.nextRunAt <= Date.now();
      if (!due && remaining(slot, c) !== null) continue;
      const r = await beatChunk(slot, c);
      if (r) results.push(r);
    }
    if (slot.cancelled) return;
    const live = slot.chunks.filter((c) => ACTIVE.has(c.state));
    const firstLive = live.map((c) => remaining(slot, c)).find((m) => m !== null);
    if (firstLive !== undefined) slot.currentStart = hhmm(firstLive);
    if (results.length) {
      const bad = results.find((r) => !r.ok);
      slot.heartbeat = { at: Date.now(), ok: !bad, ...(bad ? { message: bad.message } : {}) };
      onHoldChange(slot.date);
    }
    if (!live.length) {
      const failed = slot.chunks.some((c) => c.state === "gave-up");
      await end(slot, failed ? `Gave up after ${config.maxFails} failed attempts in a row` : null);
    } else {
      save();
    }
  }

  async function end(slot, reason) {
    slot.cancelled = true;
    const i = data.slots.indexOf(slot);
    if (i >= 0) data.slots.splice(i, 1);
    if (reason) data.failed.push({ id: slot.id, owner: slot.owner, room: slot.room, date: slot.date, start: slot.start,
      end: slot.end, endReason: reason, endedAt: Date.now(), heartbeat: slot.heartbeat });
    save();
    await Promise.all(slot.chunks.map((c) => releaseChunk(slot, c)));
    save();
    onHoldChange(slot.date);
    log(`[slot] ${slot.id} ${slot.room} ${slot.date} ${slot.start}–${slot.end} ended${reason ? `: ${reason}` : ""}`);
  }

  function tick() {
    data.failed = data.failed.filter((f) => Date.now() - f.endedAt < config.failedReportMs);
    for (const slot of [...data.slots]) {
      if (running.size >= config.concurrency) break;
      if (running.has(slot.id)) continue;
      const needsWork = slot.chunks.some((c) => ACTIVE.has(c.state) &&
        ((c.nextRunAt !== null && c.nextRunAt <= Date.now()) || remaining(slot, c) === null));
      if (!needsWork) continue;
      running.add(slot.id);
      beatSlot(slot)
        .catch((e) => log(`[slot] ${slot.id} heartbeat crashed: ${e.stack || e.message}`))
        .finally(() => running.delete(slot.id));
    }
  }

  return {
    start() {
      // After a restart, refresh every hold now: each chunk releases its saved LibCal session and holds again.
      for (const s of data.slots) for (const c of s.chunks) if (ACTIVE.has(c.state)) c.nextRunAt = Date.now();
      setInterval(tick, 1000).unref();
      tick();
    },

    create({ owner, room, date, start, end: finish }) {
      const slot = { id: data.nextId++, owner, eid: room.eid, gid: room.gid, room: room.name, date, start, end: finish,
        currentStart: start, createdAt: Date.now(), heartbeat: null,
        chunks: split(start, finish).map((c) => ({ ...c, state: "waiting", fails: 0, nextRunAt: Date.now(), session: null })) };
      data.slots.push(slot);
      save();
      setImmediate(tick);
      log(`[slot] ${slot.id} ${slot.room} ${date} ${start}–${finish} started by ${owner}`);
      return slot;
    },

    cancel: (slot) => end(slot, null),

    /** The shape the front end expects (docs/SPEC.md §2). LibCal sessions never leave the server. */
    view(slot, withOwner) {
      const live = slot.chunks.filter((c) => ACTIVE.has(c.state));
      const next = live.map((c) => c.nextRunAt).filter((t) => t !== null);
      return {
        id: slot.id, eid: slot.eid, room: slot.room, date: slot.date, start: slot.start, end: slot.end,
        currentStart: slot.currentStart, ...(withOwner ? { owner: slot.owner } : {}),
        heartbeat: slot.heartbeat, nextRunAt: next.length ? Math.min(...next) : null,
        fails: Math.max(0, ...live.map((c) => c.fails || 0)), maxFails: config.maxFails,
        chunks: slot.chunks.map((c) => ({ start: c.start, end: c.end, state: c.state, ...(c.message ? { message: c.message } : {}) })),
      };
    },
  };
}
