import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { LEDGER_MIGRATIONS, LEDGER_SCHEMA_VERSION } from "./ledger-schema.js";
import { ledgerUnavailable } from "./ledger-errors.js";
import { assertProtectedFile } from "./protected-file.js";

export const LEDGER_DB_FILENAME = "operation-ledger.sqlite";

export function openLedgerDatabase(stateDir) {
  // Files created by SQLite itself (db/WAL/journal) must not inherit a wide umask.
  try { process.umask(0o077); } catch { /* best effort */ }
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { chmodSync(stateDir, 0o700); } catch { /* best effort on non-POSIX */ }
  } catch (error) {
    throw ledgerUnavailable("Helper state directory cannot be created", { cause: error });
  }
  const dbPath = path.join(stateDir, LEDGER_DB_FILENAME);
  const existed = existsSync(dbPath);
  let db;
  try {
    if (existed) assertProtectedFile(dbPath, 0o600, "Operation ledger database file");
    const fd = openSync(dbPath, "a", 0o600);
    closeSync(fd);
    assertProtectedFile(dbPath, 0o600, "Operation ledger database file");
    db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw ledgerUnavailable("Operation ledger integrity check failed");
    migrate(db);
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    if (error?.code === "ledger_unavailable") throw error;
    throw ledgerUnavailable("Operation ledger cannot be opened", { cause: error });
  }
  return { db, existed };
}

function migrate(db) {
  const current = db.pragma("user_version", { simple: true });
  if (current > LEDGER_SCHEMA_VERSION) {
    throw ledgerUnavailable("Operation ledger schema version is newer than supported", { reason: "unknown_schema_version" });
  }
  for (const migration of LEDGER_MIGRATIONS) {
    if (current >= migration.version) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.pragma(`user_version = ${migration.version}`);
      db.prepare("INSERT INTO metadata (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(migration.version));
    })();
  }
}
