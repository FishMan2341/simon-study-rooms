// All settings come from environment variables; see .env.example.
const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);

export const config = {
  port: num("PORT", 8787),
  production: env.NODE_ENV === "production",
  dataDir: env.DATA_DIR || ".data",
  libcalMode: env.LIBCAL_MODE === "mock" ? "mock" : "live",
  libcal: { base: "https://simon-rochester.libcal.com", lid: 1800, gid: 0 },

  // LibCal keeps a submitted time on hold for 5 minutes. Each hold is placed again shortly before that runs out.
  holdMs: num("HOLD_MINUTES", 5) * 60_000,
  refreshMs: num("REFRESH_SECONDS", 285) * 1000,
  retryMs: num("RETRY_SECONDS", 30) * 1000,
  maxFails: num("MAX_FAILS", 10),
  chunkMinutes: num("CHUNK_MINUTES", 180),
  maxSlots: num("MAX_SLOTS", 5),
  concurrency: num("CONCURRENCY", 3),
  bookDays: 7,
  cacheMs: 60_000,
  failedReportMs: 3600_000,

  sessionDays: num("SESSION_DAYS", 7),
  sessionSecret: env.SESSION_SECRET || null,
  adminUsername: env.ADMIN_USERNAME || null,
  adminPassword: env.ADMIN_PASSWORD || null,
};
