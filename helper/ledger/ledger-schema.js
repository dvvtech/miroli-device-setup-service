export const LEDGER_SCHEMA_VERSION = 1;

const MIGRATION_1 = `
CREATE TABLE metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE device_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  device_epoch TEXT NOT NULL,
  reset_phase TEXT NOT NULL DEFAULT 'not_requested',
  last_reset_id TEXT
);
CREATE TABLE operations (
  device_epoch TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  fingerprint BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  state TEXT NOT NULL,
  result_code TEXT,
  ipv4_address TEXT,
  native_operation_id TEXT,
  rollback_state TEXT NOT NULL DEFAULT 'not_requested',
  rollback_required INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (device_epoch, operation_id)
);
CREATE TABLE connect_slot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  device_epoch TEXT NOT NULL,
  operation_id TEXT NOT NULL
);
CREATE TABLE tombstones (
  device_epoch TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  expired_at INTEGER NOT NULL,
  PRIMARY KEY (device_epoch, operation_id)
) WITHOUT ROWID;
CREATE TABLE resource_changes (
  id INTEGER PRIMARY KEY,
  device_epoch TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  existed_before INTEGER NOT NULL DEFAULT 0,
  created_for_operation INTEGER NOT NULL DEFAULT 0,
  changed_by_operation INTEGER NOT NULL DEFAULT 0,
  proof_method TEXT,
  before_json TEXT,
  after_json TEXT,
  can_restore INTEGER NOT NULL DEFAULT 1,
  change_state TEXT NOT NULL,
  outcome_code TEXT,
  UNIQUE (device_epoch, operation_id, kind, resource_id)
);
CREATE INDEX idx_resource_changes_op ON resource_changes (device_epoch, operation_id);
CREATE TABLE confirmation_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_failure_at INTEGER
);
INSERT INTO confirmation_guard (id) VALUES (1);
`;

export const LEDGER_MIGRATIONS = Object.freeze([
  Object.freeze({ version: 1, sql: MIGRATION_1 }),
]);
