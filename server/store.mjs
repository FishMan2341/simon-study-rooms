// Everything the server keeps lives in one JSON file: accounts, running slots (with their LibCal sessions, so a
// restart can release and re-place holds), recent failures and the cookie-signing secret. On Railway, DATA_DIR
// must point at a mounted volume or this is lost on every deploy.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function openStore(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "store.json");
  const data = { users: [], slots: [], failed: [], nextId: 1, secret: null };
  try {
    Object.assign(data, JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    if (e.code !== "ENOENT") throw new Error(`Can't read ${file}: ${e.message}`);
  }
  // Write to a temp file and rename, so a crash mid-write never leaves a half-written store.
  const save = () => {
    writeFileSync(file + ".tmp", JSON.stringify(data));
    renameSync(file + ".tmp", file);
  };
  return { data, save, file };
}
