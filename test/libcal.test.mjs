// Replays LibCal's real replies (data/fixtures/live-hold) through the client, without touching the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLibcal, formEncode, parseHoldReply } from "../server/libcal.mjs";
import { nyToEpoch } from "../server/time.mjs";

const fixture = (n) => readFileSync(new URL(`../data/fixtures/live-hold/${n}.json`, import.meta.url), "utf8");

function fakeLibcal(replies) {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const path = new URL(url).pathname;
    sent.push({ path, body: new URLSearchParams(opts.body), headers: opts.headers });
    return new Response(replies[path].shift(), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { sent, restore: () => { globalThis.fetch = realFetch; } };
}

test("hold: selects, stretches and submits the time like the portal, then reads the session and hold end", async () => {
  const fake = fakeLibcal({
    "/spaces/availability/grid": [fixture("grid")],
    "/spaces/availability/booking/add": [fixture("add"), fixture("update")],
    "/ajax/space/times": [fixture("times")],
    "/ajax/space/session/end": ['{"success":true}'],
  });
  try {
    const lc = createLibcal({ base: "https://simon-rochester.libcal.com", lid: 1800, gid: 0 });
    const r = await lc.hold({ eid: 154692, gid: 5471, date: "2026-11-21", start: "15:00", end: "16:00" });
    assert.equal(r.session.id, "104243113");
    assert.equal(new Date(r.heldUntil).toISOString(), "2026-11-17T18:40:00.000Z");
    assert.equal(await lc.release(r.session), true);

    assert.deepEqual(fake.sent.map((s) => s.path), ["/spaces/availability/grid", "/spaces/availability/booking/add",
      "/spaces/availability/booking/add", "/ajax/space/times", "/ajax/space/session/end"]);
    const [, add, update, times, end] = fake.sent;
    assert.equal(add.body.get("add[start]"), "2026-11-21 15:00");
    assert.equal(add.body.get("add[gid]"), "5471");
    assert.equal(update.body.get("update[end]"), "2026-11-21 16:00:00");
    assert.equal(update.body.get("bookings[0][end]"), "2026-11-21 15:30");
    assert.equal(times.body.get("bookings[0][end]"), "2026-11-21 16:00");
    assert.equal(times.body.get("method"), "11");
    assert.equal(end.body.get("session"), "104243113");
    assert.ok(fake.sent.every((s) => s.headers.referer === "https://simon-rochester.libcal.com/spaces?lid=1800&gid=0"));
  } finally {
    fake.restore();
  }
});

test("hold: a taken cell fails before anything is added", async () => {
  const grid = JSON.parse(fixture("grid"));
  for (const s of grid.slots) if (s.itemId === 154692 && s.start === "2026-11-21 15:30:00") s.className = "s-lc-eq-checkout";
  const fake = fakeLibcal({ "/spaces/availability/grid": [JSON.stringify(grid)] });
  try {
    const lc = createLibcal({ base: "https://simon-rochester.libcal.com", lid: 1800, gid: 0 });
    await assert.rejects(lc.hold({ eid: 154692, gid: 5471, date: "2026-11-21", start: "15:00", end: "16:00" }), /15:30 is not available/);
    assert.equal(fake.sent.length, 1);
  } finally {
    fake.restore();
  }
});

test("parseHoldReply copes with a page that has neither", () => {
  assert.deepEqual(parseHoldReply("<p>nothing</p>"), { id: null, heldUntil: null });
});

test("formEncode matches jQuery's nesting and leaves out empty arrays", () => {
  assert.equal(decodeURIComponent(formEncode({ a: 1, add: { eid: 2 }, bookings: [{ id: 3 }], filters: [], p: null })),
    "a=1&add[eid]=2&bookings[0][id]=3&p=");
});

test("nyToEpoch handles standard and daylight time", () => {
  assert.equal(new Date(nyToEpoch("2026-11-17", 13 * 60 + 40)).toISOString(), "2026-11-17T18:40:00.000Z");
  assert.equal(new Date(nyToEpoch("2026-07-01", 9 * 60)).toISOString(), "2026-07-01T13:00:00.000Z");
});
