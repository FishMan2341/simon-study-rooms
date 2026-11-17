Real LibCal replies from one test hold placed on 2026-11-17 at 13:34:59 (America/New_York):
room 404A (eid 154692), Saturday 2026-11-21 15:00–16:00. The hold was released 14 s later with
`/ajax/space/session/end` (`{"success":true}`). `npm test` replays these through `server/libcal.mjs`.

grid.json    POST /spaces/availability/grid
add.json     POST /spaces/availability/booking/add  (add the 15:00 cell)
update.json  POST /spaces/availability/booking/add  (stretch to 16:00)
times.json   POST /ajax/space/times                 (the email step: "held for you until 1:40pm …", session 104243113)
