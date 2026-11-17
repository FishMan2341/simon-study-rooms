// LibCal and the site both run on Simon's local time.
export const TZ = "America/New_York";

export const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
export const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
export const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
export const isDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
export const isTime = (t) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
export const weekday = (d) => new Date(d + "T12:00:00Z").getUTCDay();

const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Current date ("YYYY-MM-DD") and minute of the day in Simon's time zone. */
export function nyNow(at = new Date()) {
  const p = Object.fromEntries(parts.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}

/** The moment (ms epoch) that is `min` minutes into `date` in Simon's time zone, daylight saving included. */
export function nyToEpoch(date, min) {
  const want = Date.parse(date + "T00:00:00Z") + min * 60_000;
  let t = want + 5 * 3600_000; // EST guess, then correct by however far off New York's clock is
  for (let i = 0; i < 2; i++) {
    const n = nyNow(new Date(t));
    t -= Date.parse(n.date + "T00:00:00Z") + n.min * 60_000 - want;
  }
  return t;
}
