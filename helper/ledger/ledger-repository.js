import { LEDGER_SCHEMA_VERSION } from "./ledger-schema.js";
import { identityUnavailable } from "./ledger-errors.js";

const toBool = (v) => (v === null || v === undefined ? null : Boolean(v));

export class LedgerRepository {
  constructor(db) {
    this.db = db;
  }

  transaction(fn) {
    return this.db.transaction(fn)();
  }

  getMeta(key) {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key);
    return row?.value ?? null;
  }

  identity() {
    return this.db.prepare("SELECT device_epoch, reset_phase, last_reset_id FROM device_identity WHERE id = 1").get() ?? null;
  }

  setIdentity(deviceEpoch, resetPhase = "not_requested", lastResetId = null) {
    this.db.prepare(
      "INSERT INTO device_identity (id, device_epoch, reset_phase, last_reset_id) VALUES (1, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET device_epoch = excluded.device_epoch, reset_phase = excluded.reset_phase, last_reset_id = excluded.last_reset_id",
    ).run(deviceEpoch, resetPhase, lastResetId);
  }

  assertSchemaVersion() {
    const version = this.getMeta("schema_version");
    if (version !== String(LEDGER_SCHEMA_VERSION)) {
      throw identityUnavailable("Operation ledger schema version is not supported", { reason: "unknown_schema_version" });
    }
  }

  getOperation(deviceEpoch, operationId) {
    const row = this.db.prepare(
      "SELECT * FROM operations WHERE device_epoch = ? AND operation_id = ?",
    ).get(deviceEpoch, operationId);
    return row ? normalizeOperationRow(row) : null;
  }

  insertOperation({ deviceEpoch, operationId, operationType, fingerprint, keyVersion, now }) {
    this.db.prepare(
      "INSERT INTO operations (device_epoch, operation_id, operation_type, fingerprint, key_version, state, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?)",
    ).run(deviceEpoch, operationId, operationType, fingerprint, keyVersion, now, now);
  }

  updateOperation(deviceEpoch, operationId, fields, now) {
    const columns = {
      state: "state", resultCode: "result_code", ipv4Address: "ipv4_address",
      nativeOperationId: "native_operation_id", rollbackState: "rollback_state",
      rollbackRequired: "rollback_required", completedAt: "completed_at",
    };
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!(key in columns)) throw new TypeError(`Unknown operation field ${key}`);
      sets.push(`${columns[key]} = ?`);
      values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    sets.push("updated_at = ?");
    values.push(now, deviceEpoch, operationId);
    return this.db.prepare(`UPDATE operations SET ${sets.join(", ")} WHERE device_epoch = ? AND operation_id = ?`).run(...values).changes;
  }

  claimStarting(deviceEpoch, operationId, now) {
    return this.db.prepare(
      "UPDATE operations SET state = 'starting', updated_at = ? WHERE device_epoch = ? AND operation_id = ? AND state = 'accepted'",
    ).run(now, deviceEpoch, operationId).changes;
  }

  connectSlot() {
    const row = this.db.prepare("SELECT device_epoch, operation_id FROM connect_slot WHERE id = 1").get();
    return row ? { deviceEpoch: row.device_epoch, operationId: row.operation_id } : null;
  }

  acquireConnectSlot(deviceEpoch, operationId) {
    const result = this.db.prepare("INSERT OR IGNORE INTO connect_slot (id, device_epoch, operation_id) VALUES (1, ?, ?)").run(deviceEpoch, operationId);
    return result.changes === 1;
  }

  releaseConnectSlot(deviceEpoch, operationId) {
    this.db.prepare("DELETE FROM connect_slot WHERE id = 1 AND device_epoch = ? AND operation_id = ?").run(deviceEpoch, operationId);
  }

  tombstone(deviceEpoch, operationId) {
    return this.db.prepare("SELECT expired_at FROM tombstones WHERE device_epoch = ? AND operation_id = ?").get(deviceEpoch, operationId) ?? null;
  }

  tombstoneCount() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get().n;
  }

  insertTombstone(deviceEpoch, operationId, expiredAt) {
    this.db.prepare("INSERT OR IGNORE INTO tombstones (device_epoch, operation_id, expired_at) VALUES (?, ?, ?)").run(deviceEpoch, operationId, expiredAt);
  }

  listOperationsByState(states) {
    const placeholders = states.map(() => "?").join(", ");
    return this.db.prepare(`SELECT * FROM operations WHERE state IN (${placeholders}) ORDER BY created_at`).all(...states).map(normalizeOperationRow);
  }

  listTerminalOperationsBefore(cutoffMs) {
    return this.db.prepare(
      "SELECT * FROM operations WHERE state IN ('completed', 'failed') AND completed_at IS NOT NULL AND completed_at < ? ORDER BY completed_at",
    ).all(cutoffMs).map(normalizeOperationRow);
  }

  deleteOperation(deviceEpoch, operationId) {
    this.db.prepare("DELETE FROM operations WHERE device_epoch = ? AND operation_id = ?").run(deviceEpoch, operationId);
    this.db.prepare("DELETE FROM resource_changes WHERE device_epoch = ? AND operation_id = ?").run(deviceEpoch, operationId);
  }

  insertResourceChange(entry) {
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO resource_changes (device_epoch, operation_id, kind, resource_id, resource_type, existed_before, created_for_operation, changed_by_operation, proof_method, before_json, after_json, can_restore, change_state) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent')",
    ).run(
      entry.deviceEpoch, entry.operationId, entry.kind ?? "connect", entry.resourceId, entry.resourceType,
      entry.existedBefore ? 1 : 0, entry.createdForOperation ? 1 : 0, entry.changedByOperation ? 1 : 0,
      entry.proofMethod ?? null,
      entry.before ? JSON.stringify(entry.before) : null,
      entry.after ? JSON.stringify(entry.after) : null,
      entry.canRestore === false ? 0 : 1,
    );
    return result.changes === 1;
  }

  setResourceChangeState(deviceEpoch, operationId, kind, resourceId, state, outcomeCode = null) {
    return this.db.prepare(
      "UPDATE resource_changes SET change_state = ?, outcome_code = ? WHERE device_epoch = ? AND operation_id = ? AND kind = ? AND resource_id = ?",
    ).run(state, outcomeCode, deviceEpoch, operationId, kind, resourceId).changes;
  }

  listResourceChanges(deviceEpoch, operationId) {
    return this.db.prepare(
      "SELECT * FROM resource_changes WHERE device_epoch = ? AND operation_id = ? ORDER BY id",
    ).all(deviceEpoch, operationId).map(normalizeResourceRow);
  }

  confirmationGuard() {
    const row = this.db.prepare("SELECT consecutive_failures, cooldown_until, last_failure_at FROM confirmation_guard WHERE id = 1").get();
    return row ? { consecutiveFailures: row.consecutive_failures, cooldownUntil: row.cooldown_until, lastFailureAt: row.last_failure_at } : null;
  }

  setConfirmationGuard({ consecutiveFailures, cooldownUntil, lastFailureAt }) {
    this.db.prepare(
      "UPDATE confirmation_guard SET consecutive_failures = ?, cooldown_until = ?, last_failure_at = ? WHERE id = 1",
    ).run(consecutiveFailures, cooldownUntil, lastFailureAt ?? null);
  }

  close() {
    this.db.close();
  }
}

function normalizeOperationRow(row) {
  return {
    deviceEpoch: row.device_epoch,
    operationId: row.operation_id,
    operationType: row.operation_type,
    fingerprint: row.fingerprint ? Buffer.from(row.fingerprint) : null,
    keyVersion: row.key_version,
    state: row.state,
    resultCode: row.result_code,
    ipv4Address: row.ipv4_address,
    nativeOperationId: row.native_operation_id,
    rollbackState: row.rollback_state,
    rollbackRequired: toBool(row.rollback_required),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function normalizeResourceRow(row) {
  return {
    id: row.id,
    deviceEpoch: row.device_epoch,
    operationId: row.operation_id,
    kind: row.kind,
    resourceId: row.resource_id,
    resourceType: row.resource_type,
    existedBefore: Boolean(row.existed_before),
    createdForOperation: Boolean(row.created_for_operation),
    changedByOperation: Boolean(row.changed_by_operation),
    proofMethod: row.proof_method,
    before: row.before_json ? JSON.parse(row.before_json) : null,
    after: row.after_json ? JSON.parse(row.after_json) : null,
    canRestore: Boolean(row.can_restore),
    changeState: row.change_state,
    outcomeCode: row.outcome_code,
  };
}
